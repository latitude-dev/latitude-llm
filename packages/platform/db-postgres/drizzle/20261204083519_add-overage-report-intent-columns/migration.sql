ALTER TABLE "latitude"."billing_usage_periods" ADD COLUMN "overage_report_from_credits" integer;--> statement-breakpoint
ALTER TABLE "latitude"."billing_usage_periods" ADD COLUMN "overage_report_to_credits" integer;--> statement-breakpoint
ALTER TABLE "latitude"."billing_usage_periods" ADD COLUMN "overage_report_stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "latitude"."billing_usage_periods" ADD COLUMN "overage_report_reserved_at" timestamp with time zone;