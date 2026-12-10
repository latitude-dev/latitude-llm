import * as aws from "@pulumi/aws"
import { all } from "@pulumi/pulumi"
import type { EnvironmentConfig } from "../config.ts"
import type { Ec2SecurityGroup, Ec2Subnet, Ec2Vpc } from "./types.ts"

export interface ClickhousePrivateLinkConfig {
  serviceName: string
  hostname: string
}

export function createClickhousePrivateLink({
  name,
  config,
  connection,
  vpc,
  privateSubnets,
  clientSecurityGroups,
}: {
  name: string
  config: EnvironmentConfig
  connection: ClickhousePrivateLinkConfig
  vpc: Ec2Vpc
  privateSubnets: Ec2Subnet[]
  clientSecurityGroups: Ec2SecurityGroup[]
}) {
  const tags = { Environment: config.name }
  const securityGroup = new aws.ec2.SecurityGroup(`${name}-clickhouse-endpoint-sg`, {
    vpcId: vpc.id,
    description: "ClickHouse PrivateLink access from ECS and bastion",
    ingress: [8443, 9440].map((port) => ({
      protocol: "tcp",
      fromPort: port,
      toPort: port,
      securityGroups: clientSecurityGroups.map((group) => group.id),
    })),
    tags,
  })

  const endpoint = new aws.ec2.VpcEndpoint(`${name}-clickhouse-endpoint`, {
    vpcId: vpc.id,
    serviceName: connection.serviceName,
    vpcEndpointType: "Interface",
    subnetIds: privateSubnets.map((subnet) => subnet.id),
    securityGroupIds: [securityGroup.id],
    privateDnsEnabled: false,
    tags,
  })

  const zone = new aws.route53.Zone(`${name}-clickhouse-private-zone`, {
    name: connection.hostname,
    vpcs: [{ vpcId: vpc.id }],
    tags,
  })

  new aws.route53.Record(`${name}-clickhouse-private-dns`, {
    zoneId: zone.zoneId,
    name: connection.hostname,
    type: "A",
    ttl: 60,
    records: endpoint.networkInterfaceIds.apply((ids) =>
      all(ids.map((id) => aws.ec2.getNetworkInterfaceOutput({ id }).privateIp)),
    ),
  })

  return { endpoint, hostname: connection.hostname }
}
