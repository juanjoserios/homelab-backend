CREATE TABLE "device_telemetry_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"protocol_version" integer DEFAULT 2 NOT NULL,
	"measured_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"measurement_count" integer NOT NULL,
	CONSTRAINT "device_telemetry_messages_protocol_version_ck" CHECK ("device_telemetry_messages"."protocol_version" = 2),
	CONSTRAINT "device_telemetry_messages_measurement_count_ck" CHECK ("device_telemetry_messages"."measurement_count" BETWEEN 1 AND 100)
);
--> statement-breakpoint
ALTER TABLE "device_telemetry_messages" ADD CONSTRAINT "device_telemetry_messages_home_device_fk" FOREIGN KEY ("home_id","device_id") REFERENCES "public"."devices"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "device_telemetry_messages_device_message_uq" ON "device_telemetry_messages" USING btree ("device_id","message_id");--> statement-breakpoint
CREATE INDEX "device_telemetry_messages_home_received_idx" ON "device_telemetry_messages" USING btree ("home_id","received_at" DESC NULLS LAST);