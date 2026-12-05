ALTER TABLE "device_credentials" ADD COLUMN "provisioning_status" varchar(20) DEFAULT 'PENDING' NOT NULL;--> statement-breakpoint
ALTER TABLE "device_credentials" ADD COLUMN "provisioning_error" text;--> statement-breakpoint
ALTER TABLE "device_credentials" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "device_credentials_active_device_uq" ON "device_credentials" USING btree ("home_id","device_id") WHERE "device_credentials"."provisioning_status" = 'ACTIVE' AND "device_credentials"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "device_credentials_status_created_idx" ON "device_credentials" USING btree ("provisioning_status","created_at");--> statement-breakpoint
ALTER TABLE "device_credentials" ADD CONSTRAINT "device_credentials_provisioning_status_ck" CHECK ("device_credentials"."provisioning_status" IN ('PENDING', 'ACTIVE', 'FAILED', 'REVOKED'));