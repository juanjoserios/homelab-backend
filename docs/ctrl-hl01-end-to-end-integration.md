# HomeLab — Integración end-to-end con CTRL-HL01

- **Fecha de validación:** 9 de diciembre de 2026 (hora de Argentina, UTC-3).
- **Entorno:** desarrollo local, base de datos `homelab_test`.
- **Controlador validado:** simulador nativo Linux de CTRL-HL01.
**Estado:** integración funcional verificada mediante pruebas operativas.

---

## 1. Propósito y alcance

Este documento registra la integración funcional entre el frontend HomeLab,
el backend HTTP, PostgreSQL, Mosquitto MQTT y CTRL-HL01.

La integración permite:

- Consultar desde HomeLab el estado reportado por CTRL-HL01.
- Solicitar cambios de temperatura objetivo y modo de funcionamiento.
- Controlar el relé cuando el termostato está en modo MANUAL.
- Seguir el ciclo de vida de las órdenes hasta obtener su resultado.
- Recibir telemetría generada por CTRL-HL01 y persistirla en PostgreSQL.
- Comprobar el funcionamiento automático del termostato y el consumo
  energético simulado.

La prueba se realizó con el ejecutable nativo Linux del controlador:

`build/native_controller_jsonl`

No se utilizó un STM32, ESP32 ni un relé físico. Los resultados demuestran
la integración del software y del simulador, no el funcionamiento eléctrico
de hardware real.

Este documento complementa la documentación del bridge y del contrato MQTT.
Registra una etapa posterior de integración que incorpora el ciclo HTTP y
el ciclo de vida persistido de los comandos.

---

## 2. Arquitectura integrada

### 2.1. Camino de comandos

```text
HomeLab Frontend
      |
      | HTTP autenticado + CSRF
      v
HomeLab Backend / Fastify
      |
      | autorización del hogar y dispositivo
      v
Servicio de comandos
      |
      +------> PostgreSQL
      |        commands
      |        command_events
      |
      | MQTT QoS 1
      v
Mosquitto
      |
      | homelab/v1/devices/{deviceId}/commands
      v
Bridge TypeScript
      |
      | stdin: protocolo JSONL
      v
CTRL-HL01 — núcleo C
      |
      | stdout: command-result / snapshots
      v
Bridge TypeScript
      |
      | MQTT QoS 1
      v
Mosquitto
      |
      | homelab/v1/devices/{deviceId}/command-results
      v
Consumidor de resultados del backend
      |
      v
PostgreSQL
      |
      | consulta del estado y seguimiento
      v
HomeLab Backend / Frontend
```

### 2.2. Camino de telemetría

```text
CTRL-HL01 — núcleo C
      |
      | snapshots JSONL
      v
Bridge TypeScript
      |
      | MQTT QoS 1
      | protocolo de telemetría v2
      v
Mosquitto
      |
      | homelab/v1/devices/{deviceId}/telemetry
      v
Consumidor MQTT del backend
      |
      | validación e idempotencia
      v
PostgreSQL
      |
      +------> device_telemetry_messages
      |
      +------> measurements
      |
      +------> device_capability_states
      |
      v
API de lectura HomeLab
      |
      v
Frontend
```

### 2.3. Responsabilidad de cada componente

| Componente | Responsabilidad |
|---|---|
| Frontend React | Presentación del estado y controles del dispositivo |
| Backend HTTP | Autenticación, autorización, validación y seguimiento de comandos |
| Servicio de comandos | Coordinar la creación y transición de las órdenes |
| PostgreSQL | Persistir comandos, eventos, estados y telemetría |
| Mosquitto | Transporte MQTT entre backend y dispositivo |
| Bridge TypeScript | Traducir MQTT a JSONL y JSONL a MQTT |
| Thermostat Core C | Aplicar las reglas de control y seguridad |
| Simulador nativo | Representar sensores, relé, potencia y energía en Linux |

Thermostat Core es la autoridad sobre las reglas de funcionamiento del
termostato. El backend no reemplaza la lógica de control del núcleo C.

---

## 3. Integración HTTP de comandos

### 3.1. Solicitud de una orden

El frontend utiliza el repositorio HTTP `HttpDeviceCommandRepository`.

Endpoint de creación:

```http
POST /api/homes/{homeId}/devices/{deviceId}/commands
```

El endpoint requiere una sesión autenticada y autorización sobre el hogar
y el dispositivo.

Las solicitudes mutables utilizan protección CSRF. El token se envía
mediante `X-CSRF-Token` y debe coincidir con la cookie CSRF correspondiente
a la configuración del entorno.

Nombres de cookie utilizados:

- Desarrollo: `homelab_csrf`.
- Producción: `__Host-homelab_csrf`.

El frontend también envía una clave mediante el encabezado
`Idempotency-Key` para identificar la operación.

### 3.2. Tipos de comandos

| Comando | Propósito | Estado reportado |
|---|---|---|
| `SET_TARGET_TEMPERATURE` | Modificar la temperatura objetivo | `TARGET_TEMPERATURE` |
| `SET_THERMOSTAT_MODE` | Seleccionar `AUTO` o `MANUAL` | `THERMOSTAT_MODE` |
| `SET_RELAY` | Solicitar encendido o apagado del relé | `RELAY_OUTPUT` |

El comando de relé y el estado reportado del relé son conceptos distintos:
la solicitud expresa una intención de control y `RELAY_OUTPUT` informa
el estado que confirmó el controlador.

### 3.3. Seguimiento del comando

Endpoint de consulta:

```http
GET /api/homes/{homeId}/commands/{commandId}
```

El frontend consulta el estado hasta alcanzar un resultado terminal.

Estados del ciclo de vida:

- `PENDING`: comando registrado.
- `SENT`: comando enviado al canal de comunicación.
- `ACKNOWLEDGED`: ejecución confirmada por el dispositivo.
- `FAILED`: operación fallida.
- `CANCELLED`: operación cancelada.
- `TIMEOUT`: operación sin confirmación dentro del plazo aplicable.

Los eventos se registran en `command_events` y el estado vigente en
`commands`.

La interfaz utiliza el estado reportado para reflejar el resultado.
No considera ejecutado un comando solamente porque el usuario lo solicitó.

### 3.4. Confirmación y errores de comunicación

Un error de red durante el envío o seguimiento puede dejar incierto
el resultado de una orden. El frontend evita reenviar automáticamente
una operación cuyo resultado todavía no se conoce.

Mientras existe una orden activa o de resultado incierto, los controles
correspondientes permanecen bloqueados hasta resolver su estado.

---

## 4. Controles y protecciones de CTRL-HL01

La tarjeta `HomeDeviceCard` adapta los controles al modo reportado
por el controlador.

### Modo AUTO

- El controlador decide el estado del relé según su lógica de termostato.
- El usuario puede modificar la temperatura objetivo.
- El relé no se controla manualmente desde la interfaz.

### Modo MANUAL

- El usuario puede solicitar encender o apagar el relé.
- La temperatura objetivo no se presenta como control activo del modo AUTO.
- El núcleo C mantiene la validación de las órdenes y las protecciones.

### Interbloqueos

La interfaz solo habilita una solicitud de encendido manual cuando
el dispositivo está disponible y las condiciones de seguridad reportadas
lo permiten:

- Comunicación del sensor disponible.
- Temperatura válida.
- Ausencia de falla del actuador.

La operación de apagado se mantiene disponible aunque el sensor no
esté saludable, siempre que el dispositivo esté accesible.

Estas verificaciones de interfaz complementan las protecciones del núcleo C;
no las sustituyen.

---

## 5. Telemetría y persistencia

El bridge recibe snapshots del proceso C y los convierte en mensajes MQTT.

La integración utiliza el namespace:

```text
homelab/v1/devices/{deviceId}/telemetry
```

El namespace del topic y la versión del payload son conceptos independientes.
En esta validación se observó el protocolo de telemetría **v2**.

El mensaje v2 contiene un `messageId` UUID y un conjunto de mediciones.
El backend registra la recepción en `device_telemetry_messages` y utiliza
el identificador del mensaje junto con el hash SHA-256 del payload para
detectar duplicados y conflictos.

Las mediciones se almacenan en `measurements`; los valores reportados
de las capacidades se mantienen en `device_capability_states`.

Cada mensaje observado en la prueba reciente contenía 12 mediciones.

### Capacidades relevantes

| Capacidad | Significado |
|---|---|
| `TEMPERATURE` | Temperatura medida |
| `TEMPERATURE_VALID` | Validez de la medición de temperatura |
| `HUMIDITY` | Humedad medida |
| `THERMOSTAT_MODE` | Modo reportado |
| `THERMOSTAT_STATE` | Estado operativo del termostato |
| `TARGET_TEMPERATURE` | Temperatura objetivo |
| `RELAY_OUTPUT` | Estado reportado del relé |
| `ACTUATOR_FAULT` | Indicador de falla del actuador |
| `ELECTRIC_POWER` | Potencia eléctrica simulada |
| `ELECTRIC_ENERGY` | Energía acumulada en kWh |

La disponibilidad del dispositivo se refleja mediante la conectividad
y la recepción de telemetría; no debe confundirse con la implementación
de un topic MQTT independiente de disponibilidad.

---

## 6. Procedimiento de ejecución en desarrollo

### 6.1. Prerrequisitos

Antes de iniciar la integración deben estar disponibles:

- Contenedor PostgreSQL.
- Contenedor Mosquitto.
- Configuración local del backend.
- Credenciales privadas del dispositivo CTRL-HL01.
- Ejecutable `build/native_controller_jsonl`.
- Dependencias instaladas en backend y frontend.

Las pruebas deben utilizar la base `homelab_test`, no la base de datos
de uso general o producción.

No mostrar ni copiar contraseñas, tokens, cookies ni archivos privados
de credenciales en documentación o salidas compartidas.

### 6.2. Iniciar el backend

Desde el repositorio del backend:

```bash
cd /media/juanjo/Zorin_Disco/apps/homelab-backend
npm run dev
```

Comprobar la disponibilidad:

```bash
curl -i http://127.0.0.1:3000/health/ready
```

La respuesta esperada es HTTP 200 con:

- Base de datos conectada.
- Cliente MQTT del backend conectado.
- Provisionador conectado.
- Consumidor de telemetría suscripto.
- Consumidor de resultados de comandos suscripto.

### 6.3. Iniciar el bridge y el simulador

En otra terminal:

```bash
cd /media/juanjo/Zorin_Disco/apps/homelab-backend
npm run device:run-ctrl-hl01 -- --interactive
```

El bridge inicia su propio proceso:

```text
CTRL-HL01/build/native_controller_jsonl
```

Espera la restauración del acumulado energético antes de habilitar
la recepción de comandos.

La opción `--interactive` habilita la consola de entrada asociada
a esa misma instancia del simulador. Puede utilizarse para introducir
estímulos de prueba, como cambios de temperatura ambiente.

**No ejecutar `make simulator` en paralelo con el bridge.**

`make simulator` inicia otro ejecutable (`native_controller`) con
un estado independiente. Consultar esa segunda instancia no permite
verificar el estado del proceso C que está conectado a MQTT.

Para esta integración debe utilizarse la consola del bridge con
`--interactive`.

### 6.4. Iniciar el frontend

En otra terminal:

```bash
cd /media/juanjo/Zorin_Disco/Proyectos/homelab-smart-home
npm run dev
```

Abrir la dirección local que indique Vite, normalmente:

```text
http://localhost:5173
```

Comprobar que CTRL-HL01 aparezca disponible y que los valores mostrados
correspondan al estado reportado por el backend.

---

## 7. Matriz de pruebas end-to-end

Las siguientes pruebas se realizaron sobre la integración operativa
del frontend, backend, PostgreSQL, Mosquitto, bridge y simulador nativo.

| ID | Escenario | Resultado observado |
|---|---|---|
| E2E-01 | Inicio del backend y dependencias MQTT/DB | Correcto |
| E2E-02 | Endpoint `/health/ready` | HTTP 200 |
| E2E-03 | Conexión del bridge al broker MQTT | Correcta |
| E2E-04 | Inicio del proceso `native_controller_jsonl` | Correcto |
| E2E-05 | Restauración del acumulado energético | Correcta |
| E2E-06 | Telemetría del controlador visible en HomeLab | Correcto |
| E2E-07 | Cambio de temperatura objetivo desde el frontend | `ACKNOWLEDGED`; valor reportado actualizado |
| E2E-08 | Cambio de modo AUTO a MANUAL | `ACKNOWLEDGED`; estado deseado y reportado coincidentes |
| E2E-09 | Cambio de modo MANUAL a AUTO | `ACKNOWLEDGED`; estado deseado y reportado coincidentes |
| E2E-10 | Encendido manual del relé | Confirmado en estado reportado y potencia |
| E2E-11 | Apagado manual del relé | Confirmado; potencia reportada en 0 W |
| E2E-12 | Respuesta automática del termostato ante cambios de temperatura | Relé activado y desactivado según la lógica del controlador |
| E2E-13 | Energía con relé activo | El acumulado aumentó |
| E2E-14 | Energía con relé apagado | El acumulado dejó de aumentar |
| E2E-15 | Persistencia de órdenes y eventos | Confirmada en PostgreSQL |
| E2E-16 | Recepción de telemetría v2 | Confirmada en PostgreSQL |
| E2E-17 | Seguimiento de órdenes desde el frontend | Resultados terminales recibidos |
| E2E-18 | Estado final del dispositivo | ONLINE y consistente con el último snapshot |

### 7.1. Prueba de control automático

La prueba se realizó con el termostato en modo AUTO.

Se modificó la temperatura ambiente desde la consola interactiva
del simulador y se observó la respuesta del controlador.

Resultados observados:

- El relé pasó a estado activo.
- La potencia simulada reportó 1000 W.
- La energía acumulada comenzó a aumentar.
- Al cambiar nuevamente la temperatura ambiente, el relé pasó
  a estado apagado.
- La potencia reportó 0 W.
- El acumulado energético dejó de aumentar mientras el relé permaneció
  apagado.

La prueba valida la respuesta del Thermostat Core y la propagación de
sus cambios de estado a través del bridge, MQTT, backend y frontend.

No representa una medición eléctrica física.

### 7.2. Prueba de cambios de modo

Se probaron ambas transiciones desde los controles del frontend:

```text
AUTO -> MANUAL
MANUAL -> AUTO
```

En PostgreSQL se comprobó que `desired_value` y `reported_value`
de `THERMOSTAT_MODE` terminaran coincidiendo con el modo solicitado.

### 7.3. Prueba de relé manual

Se solicitaron las dos operaciones desde el frontend:

```text
SET_RELAY true
SET_RELAY false
```

Se verificó el resultado del comando y el estado reportado:

- Relé encendido: `RELAY_OUTPUT = true`.
- Relé apagado: `RELAY_OUTPUT = false`.
- Con relé apagado: `ELECTRIC_POWER = 0 W`.

### 7.4. Persistencia de comandos

Se inspeccionó la tabla `commands` y su historial `command_events`.

Los comandos recientes de la validación finalizaron en `ACKNOWLEDGED`,
sin `error_code`, y presentaron la secuencia:

```text
PENDING -> SENT -> ACKNOWLEDGED
```

La confirmación persistida permite seguir el ciclo de vida desde
la capa HTTP hasta el resultado del dispositivo.

### 7.5. Persistencia de telemetría v2

Se consultaron los diez mensajes más recientes de
`device_telemetry_messages`.

Resultado observado:

| Propiedad | Resultado |
|---|---:|
| Mensajes inspeccionados | 10 |
| `protocol_version` | 2 en los 10 |
| `measurement_count` | 12 en cada mensaje |
| `message_id` | Único en los 10 registros |
| `payload_hash` | Registrado y distinto en los 10 registros |
| Frecuencia observada | Aproximadamente 1 mensaje por segundo |
| Diferencia `measured_at` / `received_at` | Aproximadamente 1 ms |

Esto confirma la recepción y el registro de los mensajes v2 observados.
La persistencia de las mediciones individuales se realiza por separado
en la tabla `measurements`.

---

## 8. Estado observado al finalizar la validación

En la consulta consolidada de estado realizada el 10 de diciembre de 2026
a la 01:31 UTC (9 de diciembre, 22:31 en Argentina), se observó:

| Capacidad | Valor reportado |
|---|---:|
| Estado del dispositivo | ONLINE |
| `ACTUATOR_FAULT` | `false` |
| `TEMPERATURE_VALID` | `true` |
| `TEMPERATURE` | 20 °C |
| `TARGET_TEMPERATURE` | 21 °C |
| `THERMOSTAT_MODE` | `AUTO` |
| `THERMOSTAT_STATE` | `IDLE` |
| `RELAY_OUTPUT` | `false` |
| `ELECTRIC_POWER` | 0 W |
| `ELECTRIC_ENERGY` | 0.558235712 kWh |

Para temperatura objetivo y modo se comprobó la coincidencia entre
estado deseado y reportado.

Este cuadro es una fotografía histórica del estado de esa ejecución,
no una garantía sobre el estado de una sesión posterior.

---

## 9. Evidencias SQL de diagnóstico

Las siguientes consultas son de solo lectura y se pueden utilizar
para repetir las verificaciones.

Los ejemplos utilizan el identificador del dispositivo empleado
en esta validación. Si el dispositivo se vuelve a aprovisionar,
se debe sustituir por su nuevo UUID.

### 9.1. Estado deseado y reportado

```sql
SELECT
    ct.code,
    s.desired_value,
    s.reported_value,
    s.reported_at
FROM device_capability_states AS s
JOIN device_capabilities AS dc
    ON dc.id = s.capability_id
JOIN capability_types AS ct
    ON ct.code = dc.capability_type_code
WHERE dc.device_id = 'f7a797cf-41cf-4f6f-b01a-ace27aab34f6'
ORDER BY ct.code;
```

### 9.2. Historial reciente de comandos

```sql
SELECT
    c.id,
    c.created_at,
    ct.code AS capability_code,
    c.desired_value,
    c.status,
    c.sent_at,
    c.completed_at,
    c.error_code,
    c.error_message
FROM commands AS c
JOIN device_capabilities AS dc
    ON dc.id = c.capability_id
JOIN capability_types AS ct
    ON ct.code = dc.capability_type_code
WHERE dc.device_id = 'f7a797cf-41cf-4f6f-b01a-ace27aab34f6'
ORDER BY c.created_at DESC
LIMIT 15;
```

### 9.3. Eventos de comandos

```sql
SELECT
    e.command_id,
    e.sequence,
    e.status,
    e.occurred_at,
    e.details
FROM command_events AS e
JOIN commands AS c
    ON c.id = e.command_id
JOIN device_capabilities AS dc
    ON dc.id = c.capability_id
WHERE dc.device_id = 'f7a797cf-41cf-4f6f-b01a-ace27aab34f6'
ORDER BY e.occurred_at DESC, e.sequence DESC
LIMIT 30;
```

### 9.4. Mensajes de telemetría

```sql
SELECT
    message_id,
    protocol_version,
    measured_at,
    received_at,
    measurement_count,
    payload_hash
FROM device_telemetry_messages
WHERE device_id = 'f7a797cf-41cf-4f6f-b01a-ace27aab34f6'
ORDER BY received_at DESC
LIMIT 10;
```

Para ejecutar consultas desde el contenedor PostgreSQL del entorno local:

```bash
docker exec -it homelab-postgres sh -lc \
  'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -P pager=off'
```

---

## 10. Diferencia entre PUBACK y ACKNOWLEDGED

Es importante distinguir dos confirmaciones diferentes.

### PUBACK

Es la confirmación de entrega MQTT QoS 1 por parte del broker.

Indica que el broker recibió la publicación MQTT correspondiente.
No demuestra por sí solo que el núcleo C haya ejecutado el comando.

### ACKNOWLEDGED

Es el resultado funcional publicado por el bridge luego de recibir
la confirmación del núcleo C y correlacionarla con el `commandId`.

En la integración completa, el backend procesa ese resultado y actualiza
el ciclo de vida persistido del comando.

Por lo tanto:

- `PUBACK` confirma transporte MQTT.
- `ACKNOWLEDGED` confirma la ejecución reportada por CTRL-HL01.
- Ninguno de los dos demuestra el accionamiento de un relé físico
  cuando se está utilizando el simulador Linux.

---

## 11. Observaciones y pendientes técnicos

### 11.1. Restauración de la configuración del termostato al reiniciar

La restauración de la configuración operativa del termostato quedó
implementada en el bridge CTRL-HL01 y verificada mediante pruebas
de integración con el simulador nativo Linux.

Antes de crear el proceso C, el bridge recupera desde PostgreSQL:

- `TARGET_TEMPERATURE`.
- `THERMOSTAT_MODE`.

La recuperación utiliza exclusivamente `reported_value` y exige
un `reported_at` asociado. No utiliza `desired_value`, porque ese
campo puede representar una orden solicitada que todavía no fue
confirmada por el dispositivo.

Las reglas de inicialización son:

| Estado persistido | Comportamiento |
|---|---|
| Ambas capacidades sin valor reportado y sin fecha | Defaults: 24 °C y AUTO |
| Ambas capacidades con reportes confirmados y válidos | Recuperar los valores reportados |
| Solo una capacidad reportada | Rechazar el arranque |
| Valor reportado sin fecha o fecha sin valor | Rechazar el arranque |
| Tipo, unidad, modo o temperatura inválidos | Rechazar el arranque |

El setpoint recuperado debe encontrarse entre -39 y 124 °C, rango
compatible con el diferencial inicial de 1 °C y los límites del
Thermostat Core.

El bridge entrega la configuración al proceso C mediante argumentos
de inicio. De este modo, el controlador recibe el setpoint y el modo
antes de ejecutar su primer ciclo de control.

El relé no se restaura desde PostgreSQL. El controlador solicita
primero el estado físico seguro OFF durante su inicialización.

El comportamiento posterior depende del modo:

- **MANUAL:** el primer snapshot debe mostrar el relé apagado y 0 W.
  El encendido requiere una nueva orden manual explícita.
- **AUTO:** después de inicializar el relé en OFF, el primer ciclo
  evalúa la temperatura actual y la configuración restaurada. Puede
  activar el relé si las condiciones de control lo requieren.

El bridge valida el primer snapshot antes de habilitar la publicación
de telemetría y la suscripción a comandos. Comprueba que el setpoint
y el modo coincidan con los valores recuperados y que MANUAL conserve
el relé apagado.

**Verificaciones realizadas el 10 de diciembre de 2026:**

1. **AUTO con PostgreSQL real en DRY-RUN:** recuperó 21 °C, AUTO y
   0.558235712 kWh. El primer ciclo activó el relé porque la temperatura
   simulada era 22 °C, coincidente con el umbral superior.
2. **MANUAL mediante el bridge completo en DRY-RUN:** se preparó
   temporalmente el estado MANUAL en PostgreSQL, se recuperó 21 °C
   y MANUAL, y el primer snapshot confirmó relé OFF y 0 W.
3. Se restauraron exactamente los valores originales de
   `desired_value`, `reported_value`, `reported_at` y `updated_at`.
   La comparación final confirmó que PostgreSQL quedó igual que antes
   de la prueba.
4. La restauración energética se confirmó en ambos recorridos.

Las pruebas DRY-RUN no publicaron telemetría en Mosquitto ni persistieron
las mediciones generadas.

Esta validación corresponde al simulador Linux. No demuestra todavía
el comportamiento eléctrico del adaptador físico del relé en el STM32.

### 11.2. Reinicio y comandos pendientes

El bridge mantiene estructuras locales para correlacionar comandos
pendientes y resultados. Esas estructuras viven en memoria y se pierden
al cerrar el proceso.

El ciclo de vida del comando también se persiste en el backend, pero
la recuperación de operaciones cuyo resultado quedó incierto durante
un reinicio requiere una estrategia explícita de reconciliación.

**Pendiente:** definir cómo resolver comandos enviados antes de una
interrupción y determinar su resultado sin reenviarlos de manera insegura.

### 11.3. Seguridad del transporte

La configuración MQTT actual utiliza MQTT 3.1.1 sin TLS en el módulo
de conexión descrito por la documentación del bridge.

Antes de utilizar esta configuración en una red no confiable se debe
incorporar transporte cifrado y revisar las ACL y credenciales del broker.

### 11.4. Validación sobre hardware físico

La integración probada utiliza el simulador Linux.

Quedan pendientes las pruebas sobre:

- STM32 Nucleo-F446RE.
- Sensor SHT31 conectado por I2C.
- GPIO y etapa física de relé.
- Gateway ESP32-S3.
- Transporte entre ESP32 y STM32.
- Comprobaciones eléctricas y de seguridad del montaje real.

La arquitectura debe conservar el contrato MQTT y la separación entre
Thermostat Core y adaptadores de hardware.

---

## 12. Calidad del frontend

En la etapa de integración se ejecutaron las verificaciones del frontend:

| Verificación | Resultado |
|---|---|
| Vitest | 149 pruebas aprobadas |
| TypeScript (`npx tsc -b --pretty false`) | Correcto |
| ESLint (`npm run lint`) | Correcto |
| Build (`npm run build`) | Correcto |
| `git diff --check` | Correcto |

La infraestructura de pruebas utiliza jsdom. Vitest puede mostrar
una advertencia sobre el costo de crear múltiples entornos jsdom;
esa advertencia no implicó fallos en las pruebas ejecutadas.

Los cambios de integración permanecen como modificaciones locales
hasta que se realice una revisión y se autorice expresamente su publicación.

---

## 13. Relación con la documentación existente

La documentación operativa del bridge y el contrato MQTT fueron
armonizados con el estado posterior de la integración end-to-end.

La API HTTP autenticada y autorizada para solicitar comandos, la
persistencia de `commands` y `command_events`, y el procesamiento
persistente de resultados ya forman parte de la implementación
verificada. No deben seguir describiéndose como funcionalidades
pendientes.

La restauración de `TARGET_TEMPERATURE` y `THERMOSTAT_MODE` desde
valores reportados confirmados también quedó documentada como
implementada.

Los pendientes que se mantienen son los escenarios de reconciliación
de comandos con resultado incierto después de reinicios, los canales
de disponibilidad y estado independiente, el transporte MQTT cifrado
y la validación sobre hardware físico.

Los detalles operativos y el contrato actualizado se describen en:

- `docs/ctrl-hl01-mqtt-bridge.md`
- `docs/mqtt-contract.md`

La documentación distingue expresamente los resultados obtenidos
con el simulador Linux de las verificaciones todavía pendientes
sobre el STM32, el ESP32-S3 y los actuadores físicos.

## 14. Criterio de cierre de esta etapa

Se considera verificada la integración de software frontend → backend
→ MQTT → bridge → CTRL-HL01 nativo y el camino de telemetría de regreso
hasta PostgreSQL y el frontend.

La validación incluye:

- Solicitud de comandos desde la interfaz.
- Confirmación de ejecución por el controlador nativo.
- Persistencia de estados y eventos de comandos.
- Cambios de modo AUTO/MANUAL.
- Control manual del relé.
- Respuesta automática del termostato.
- Actualización de potencia y energía simuladas.
- Recepción y persistencia de telemetría v2.
- Restauración energética al reiniciar el simulador.
- Restauración del setpoint y modo desde valores reportados confirmados.
- Arranque MANUAL con relé apagado y potencia cero.
- Evaluación del primer ciclo AUTO con la configuración restaurada.
- Rechazo de estados persistidos incompletos o inconsistentes.
- Restauración exacta de PostgreSQL después de la prueba MANUAL temporal.

El cierre de esta etapa no significa que esté terminada la integración
con hardware físico ni que estén resueltos todos los escenarios de
reconciliación de comandos posteriores a reinicios.

No se realizó commit ni push como parte de esta validación.
