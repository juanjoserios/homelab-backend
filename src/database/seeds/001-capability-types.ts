import { db, pool } from "../client.js";
import { capabilityTypes } from "../schema/capabilities.js";

const capabilityTypeSeed = [
  {
    code: "TEMPERATURE",
    name: "Temperatura ambiente",
    dataType: "NUMBER",
    unit: "°C",
    isControllable: false,
  },
  {
    code: "HUMIDITY",
    name: "Humedad relativa",
    dataType: "NUMBER",
    unit: "%",
    isControllable: false,
  },
  {
    code: "TEMPERATURE_VALID",
    name: "Validez de la medición de temperatura",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "HUMIDITY_VALID",
    name: "Validez de la medición de humedad",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "SENSOR_COMMUNICATION_AVAILABLE",
    name: "Disponibilidad de comunicación con el sensor",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "ACTUATOR_FAULT",
    name: "Falla enclavada del actuador",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "TARGET_TEMPERATURE",
    name: "Temperatura objetivo",
    dataType: "NUMBER",
    unit: "°C",
    isControllable: true,
  },
  {
    code: "THERMOSTAT_MODE",
    name: "Modo de funcionamiento",
    dataType: "STRING",
    unit: null,
    isControllable: true,
  },
  {
    code: "THERMOSTAT_STATE",
    name: "Estado del termostato",
    dataType: "STRING",
    unit: null,
    isControllable: false,
  },
  {
    code: "RELAY_OUTPUT",
    name: "Salida física del relé",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "RELAY_CONTROL",
    name: "Control manual del relé",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: true,
  },
  {
    code: "MOTION_DETECTED",
    name: "Movimiento detectado",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "PRESENCE_DETECTED",
    name: "Presencia detectada",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "DOOR_CONTACT",
    name: "Contacto de puerta",
    dataType: "BOOLEAN",
    unit: null,
    isControllable: false,
  },
  {
    code: "ILLUMINANCE",
    name: "Iluminancia",
    dataType: "NUMBER",
    unit: "lx",
    isControllable: false,
  },
  {
    code: "ELECTRIC_POWER",
    name: "Potencia eléctrica",
    dataType: "NUMBER",
    unit: "W",
    isControllable: false,
  },
  {
    code: "ELECTRIC_ENERGY",
    name: "Energía eléctrica consumida",
    dataType: "NUMBER",
    unit: "kWh",
    isControllable: false,
  },
  {
    code: "CO2_CONCENTRATION",
    name: "Concentración de CO2",
    dataType: "NUMBER",
    unit: "ppm",
    isControllable: false,
  },
  {
    code: "PM25_CONCENTRATION",
    name: "Concentración de partículas PM2.5",
    dataType: "NUMBER",
    unit: "µg/m³",
    isControllable: false,
  },
  {
    code: "DEVICE_DIAGNOSTICS",
    name: "Diagnóstico del dispositivo",
    dataType: "JSON",
    unit: null,
    isControllable: false,
  },
] satisfies (typeof capabilityTypes.$inferInsert)[];

async function seedCapabilityTypes(): Promise<void> {
  try {
    const inserted = await db.transaction(async (transaction) => {
      return transaction
        .insert(capabilityTypes)
        .values(capabilityTypeSeed)
        .onConflictDoNothing({
          target: capabilityTypes.code,
        })
        .returning({
          code: capabilityTypes.code,
        });
    });

    const catalog = await db
      .select({
        code: capabilityTypes.code,
      })
      .from(capabilityTypes);

    console.info("HomeLab - Capability Types Seed");
    console.info("--------------------------------");
    console.info(`Definiciones procesadas: ${capabilityTypeSeed.length}`);
    console.info(`Nuevas capacidades: ${inserted.length}`);
    console.info(`Capacidades ya existentes: ${capabilityTypeSeed.length - inserted.length}`);
    console.info(`Total de capacidades en catálogo: ${catalog.length}`);

    if (inserted.length > 0) {
      console.info("\nCapacidades incorporadas:");

      for (const capability of inserted) {
        console.info(`  + ${capability.code}`);
      }
    }
  } catch (error) {
    console.error("Error al cargar el catálogo de capacidades:", error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

await seedCapabilityTypes();
