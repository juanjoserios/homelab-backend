CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(254) NOT NULL,
	"password_hash" varchar(255) NOT NULL,
	"display_name" varchar(120) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "home_memberships" (
	"home_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" varchar(20) NOT NULL,
	"status" varchar(20) DEFAULT 'INVITED' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "home_memberships_pk" PRIMARY KEY("home_id","user_id"),
	CONSTRAINT "home_memberships_role_ck" CHECK ("home_memberships"."role" IN ('OWNER', 'ADMIN', 'MEMBER', 'VIEWER')),
	CONSTRAINT "home_memberships_status_ck" CHECK ("home_memberships"."status" IN ('INVITED', 'ACTIVE', 'SUSPENDED'))
);
--> statement-breakpoint
CREATE TABLE "homes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(120) NOT NULL,
	"timezone" varchar(64) DEFAULT 'Etc/UTC' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "spaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "spaces_home_id_id_uq" UNIQUE("home_id","id")
);
--> statement-breakpoint
CREATE TABLE "devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_id" uuid NOT NULL,
	"current_space_id" uuid,
	"device_key" varchar(120) NOT NULL,
	"name" varchar(120) NOT NULL,
	"manufacturer" varchar(120),
	"model" varchar(120),
	"status" varchar(20) DEFAULT 'OFFLINE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "devices_home_id_id_uq" UNIQUE("home_id","id"),
	CONSTRAINT "devices_status_ck" CHECK ("devices"."status" IN ('ONLINE', 'OFFLINE', 'UNAVAILABLE'))
);
--> statement-breakpoint
CREATE TABLE "capability_types" (
	"code" varchar(50) PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"data_type" varchar(20) NOT NULL,
	"unit" varchar(30),
	"is_controllable" boolean DEFAULT false NOT NULL,
	CONSTRAINT "capability_types_data_type_ck" CHECK ("capability_types"."data_type" IN ('BOOLEAN', 'NUMBER', 'STRING', 'JSON'))
);
--> statement-breakpoint
CREATE TABLE "device_capabilities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"capability_type_code" varchar(50) NOT NULL,
	"instance_key" varchar(80) DEFAULT 'default' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "device_capabilities_home_id_id_uq" UNIQUE("home_id","id"),
	CONSTRAINT "device_capabilities_instance_key_ck" CHECK (length(trim("device_capabilities"."instance_key")) > 0)
);
--> statement-breakpoint
CREATE TABLE "device_capability_states" (
	"capability_id" uuid PRIMARY KEY NOT NULL,
	"home_id" uuid NOT NULL,
	"desired_value" jsonb,
	"reported_value" jsonb,
	"reported_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "measurements" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"home_id" uuid NOT NULL,
	"capability_id" uuid NOT NULL,
	"space_id_at_measurement" uuid,
	"value_numeric" numeric(18, 6),
	"value_boolean" boolean,
	"value_text" text,
	"value_json" jsonb,
	"measured_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" varchar(20) NOT NULL,
	"quality" varchar(20) DEFAULT 'VALID' NOT NULL,
	CONSTRAINT "measurements_exactly_one_value_ck" CHECK (num_nonnulls(
        "measurements"."value_numeric",
        "measurements"."value_boolean",
        "measurements"."value_text",
        "measurements"."value_json"
      ) = 1),
	CONSTRAINT "measurements_source_ck" CHECK ("measurements"."source" IN ('SIMULATED', 'PHYSICAL')),
	CONSTRAINT "measurements_quality_ck" CHECK ("measurements"."quality" IN ('VALID', 'SUSPECT', 'INVALID'))
);
--> statement-breakpoint
CREATE TABLE "command_events" (
	"command_id" uuid NOT NULL,
	"home_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"status" varchar(20) NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_user_id" uuid,
	CONSTRAINT "command_events_pk" PRIMARY KEY("command_id","sequence"),
	CONSTRAINT "command_events_sequence_ck" CHECK ("command_events"."sequence" > 0),
	CONSTRAINT "command_events_status_ck" CHECK ("command_events"."status" IN (
        'PENDING',
        'SENT',
        'ACKNOWLEDGED',
        'FAILED',
        'CANCELLED',
        'TIMEOUT'
      ))
);
--> statement-breakpoint
CREATE TABLE "commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_id" uuid NOT NULL,
	"capability_id" uuid NOT NULL,
	"requested_by_user_id" uuid,
	"idempotency_key" varchar(120),
	"desired_value" jsonb NOT NULL,
	"status" varchar(20) DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"error_code" varchar(80),
	"error_message" text,
	CONSTRAINT "commands_home_id_id_uq" UNIQUE("home_id","id"),
	CONSTRAINT "commands_status_ck" CHECK ("commands"."status" IN (
        'PENDING',
        'SENT',
        'ACKNOWLEDGED',
        'FAILED',
        'CANCELLED',
        'TIMEOUT'
      ))
);
--> statement-breakpoint
ALTER TABLE "home_memberships" ADD CONSTRAINT "home_memberships_home_fk" FOREIGN KEY ("home_id") REFERENCES "public"."homes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "home_memberships" ADD CONSTRAINT "home_memberships_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_home_fk" FOREIGN KEY ("home_id") REFERENCES "public"."homes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_home_fk" FOREIGN KEY ("home_id") REFERENCES "public"."homes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_home_space_fk" FOREIGN KEY ("home_id","current_space_id") REFERENCES "public"."spaces"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_capabilities" ADD CONSTRAINT "device_capabilities_home_device_fk" FOREIGN KEY ("home_id","device_id") REFERENCES "public"."devices"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_capabilities" ADD CONSTRAINT "device_capabilities_type_fk" FOREIGN KEY ("capability_type_code") REFERENCES "public"."capability_types"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_capability_states" ADD CONSTRAINT "device_capability_states_home_capability_fk" FOREIGN KEY ("home_id","capability_id") REFERENCES "public"."device_capabilities"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_home_capability_fk" FOREIGN KEY ("home_id","capability_id") REFERENCES "public"."device_capabilities"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_home_space_fk" FOREIGN KEY ("home_id","space_id_at_measurement") REFERENCES "public"."spaces"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "command_events" ADD CONSTRAINT "command_events_home_command_fk" FOREIGN KEY ("home_id","command_id") REFERENCES "public"."commands"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "command_events" ADD CONSTRAINT "command_events_home_actor_fk" FOREIGN KEY ("home_id","actor_user_id") REFERENCES "public"."home_memberships"("home_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_home_capability_fk" FOREIGN KEY ("home_id","capability_id") REFERENCES "public"."device_capabilities"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_home_requester_fk" FOREIGN KEY ("home_id","requested_by_user_id") REFERENCES "public"."home_memberships"("home_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_active_uq" ON "users" USING btree (lower("email")) WHERE "users"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "home_memberships_user_idx" ON "home_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "spaces_home_name_active_uq" ON "spaces" USING btree ("home_id",lower("name")) WHERE "spaces"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "devices_home_device_key_active_uq" ON "devices" USING btree ("home_id","device_key") WHERE "devices"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "devices_current_space_idx" ON "devices" USING btree ("current_space_id");--> statement-breakpoint
CREATE UNIQUE INDEX "device_capabilities_device_type_instance_active_uq" ON "device_capabilities" USING btree ("device_id","capability_type_code","instance_key") WHERE "device_capabilities"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "measurements_capability_measured_at_idx" ON "measurements" USING btree ("capability_id","measured_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "measurements_home_measured_at_idx" ON "measurements" USING btree ("home_id","measured_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "commands_home_idempotency_key_uq" ON "commands" USING btree ("home_id","idempotency_key") WHERE "commands"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "commands_home_created_at_idx" ON "commands" USING btree ("home_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "commands_status_created_at_idx" ON "commands" USING btree ("status","created_at");