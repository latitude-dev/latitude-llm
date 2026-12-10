# Network Diagram

Latitude production runs in AWS `eu-central-1` with public HTTPS ingress, private ECS application services, private managed data stores, AWS managed support services, and outbound TLS integrations to approved SaaS providers.

![Latitude production network diagram](./assets/latitude-network-diagram.svg)

## Diagram source

- Rendered diagram: [`./assets/latitude-network-diagram.svg`](./assets/latitude-network-diagram.svg)
- Infrastructure source of truth: `infra/` Pulumi configuration
- Last reviewed: 2026-05-20

## Production topology summary

- Public users and API clients reach Latitude through Route 53 DNS records and ACM-managed TLS certificates.
- The public Application Load Balancer lives in public subnets and accepts only HTTP/HTTPS from the internet. HTTP redirects to HTTPS when a certificate is configured.
- The ALB forwards host-based traffic to private ECS Fargate services on port `8080`:
  - `web` for the authenticated console and auth routes
  - `api` for the public API
  - `ingest` for telemetry ingestion
  - `workers` for asynchronous worker processes and Bull Board routing
  - `workflows` for the Temporal worker process
- ECS tasks run in private subnets and use the ECS task security group.
- Aurora PostgreSQL and Redis/MemoryDB run in private data subnets and accept traffic only from the ECS and bastion security groups.
- The bastion host is the controlled administrative network path for private infrastructure troubleshooting and is described as Tailscale VPN-backed in the security group configuration.
- S3 and Secrets Manager are AWS managed services reached through configured VPC endpoints where applicable.
- Application secrets, database credentials, OAuth secrets, Stripe secrets, Temporal credentials, Datadog credentials, and other provider keys are stored in AWS Secrets Manager.
- Application containers write warn/error stdout to CloudWatch; Datadog sidecars collect APM traces and metrics. The Datadog agent itself does not ship logs to CloudWatch.
- Outbound third-party integrations use TLS to approved SaaS services such as ClickHouse Cloud, Temporal Cloud, Datadog, Stripe, Mailgun, OAuth providers, Cloudflare Turnstile, PostHog, Loops, Intercom, and Voyage AI.

## ClickHouse PrivateLink

Set both Pulumi values `clickhousePrivateLinkServiceName` and `clickhousePrivateLinkHostname` from the target ClickHouse service's private endpoint settings. Do not infer them from another cluster or an unidentified VPC endpoint.

When both values are set, Pulumi creates an interface endpoint in the application VPC's private subnets. A dedicated security group allows TLS ports `8443` (HTTP) and `9440` (native migrations) from the ECS and bastion security groups. A private Route 53 zone for the exact private hostname has A records with a 60-second TTL. Pulumi reads the addresses from the endpoint's network interfaces, so an endpoint replacement updates DNS. Public DNS is unchanged. If neither value is set, no ClickHouse endpoint is created.

Apply the network resources before changing application connection URLs:

1. Preview the production stack. Check the endpoint service, VPC, subnets, security group, and DNS changes.
2. Apply the reviewed network resources. Read `outputs.clickhousePrivateLinkEndpointId` and add that ID to the target service's PrivateLink allow list in ClickHouse Cloud.
3. From the v2 VPC, verify that the private hostname resolves to the endpoint's private IP addresses. Verify TLS and an authenticated `SELECT 1` on port `8443`, and verify native TLS on port `9440`.
4. Update the AWS Secrets Manager values `latitude-production-clickhouse-url` and `latitude-production-clickhouse-migration-url`. Replace only their hostname with the verified private hostname. Preserve credentials, schemes, ports, database, and query parameters. These secret values are managed outside Pulumi; changing a local environment variable does not replace an existing value.
5. Replace ECS tasks in each service that uses the application URL, one service at a time. Confirm service health and successful ClickHouse requests. New tasks load the updated secret; existing tasks retain the old value.

Keep the previous secret versions for rollback. If verification fails after the switch, restore the previous URL versions and replace the affected tasks. Keep public access and the v1 endpoints unchanged until the private path is verified. An endpoint in the v1 VPC alone does not provide PrivateLink access from v2.

See the [ClickHouse AWS PrivateLink guide](https://clickhouse.com/docs/manage/security/aws-privatelink) for the provider settings and allow-list requirements.

## Security boundaries represented

- **Internet boundary:** only the ALB is public-facing.
- **Public subnet boundary:** public subnets host the ALB; application compute does not run there.
- **Private app subnet boundary:** ECS services receive inbound traffic only from the ALB security group on port `8080`.
- **Private data subnet boundary:** RDS and Redis receive inbound traffic only from ECS and bastion security groups on their database/cache ports.
- **Secrets boundary:** runtime secrets are retrieved from AWS Secrets Manager; secret values are not stored in code.
- **Tenant data boundary:** product data access is enforced by application-level organization context, Postgres RLS conventions, API-key organization scoping, and organization-first query patterns for telemetry analytics.
