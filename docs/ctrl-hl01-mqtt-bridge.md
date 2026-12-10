# HomeLab — Bridge MQTT CTRL-HL01

## 1. Propósito

Este documento describe el bridge que conecta el broker MQTT con el
simulador nativo CTRL-HL01, que utiliza Thermostat Core escrito en C.

El bridge se ejecuta como un proceso independiente del servidor HTTP.
Transporta comandos, valida mensajes, correlaciona solicitudes y resultados,
publica respuestas y mantiene la continuidad del acumulado energético.

La implementación verificada utiliza el ejecutable nativo Linux:

`build/native_controller_jsonl`

No representa una integración física con STM32, ESP32 ni relés reales.

## 2. Arquitectura

Flujo de comandos:

    Emisor MQTT / Backend
            |
            | homelab/v1/devices/{deviceId}/commands
            v
        Mosquitto
            |
            v
     Bridge TypeScript
            |
            | stdin: comandos JSONL
            v
     CTRL-HL01 nativo C
            |
            | stdout: command-result y snapshots JSONL
            v
     Bridge TypeScript
            |
            | MQTT QoS 1
            v
        Mosquitto
            |
            | homelab/v1/devices/{deviceId}/command-results
            v
     Emisor MQTT / Backend

Flujo de telemetría:

    CTRL-HL01 nativo
            |
            | snapshots JSONL
            v
     Bridge TypeScript
            |
            | MQTT QoS 1
            v
     homelab/v1/devices/{deviceId}/telemetry
            |
            v
     Consumidor MQTT
            |
            v
        PostgreSQL

## 3. Responsabilidades

El bridge:

1. Carga la credencial privada del dispositivo desde el archivo configurado.
2. Comprueba que la identidad corresponda al CTRL-HL01 esperado.
3. Recupera el acumulado energético desde PostgreSQL.
4. Recupera `TARGET_TEMPERATURE` y `THERMOSTAT_MODE` desde los
   últimos valores reportados y confirmados.
5. Establece la conexión MQTT del dispositivo cuando no se utiliza DRY-RUN.
6. Inicia el simulador nativo pasando la configuración recuperada como
   argumentos de proceso.
7. Valida el primer snapshot: setpoint, modo, energía inicial y estado
   seguro de MANUAL.
8. Envía la orden JSONL de restauración energética.
9. Valida un segundo snapshot que confirme el acumulado restaurado.
10. Habilita la recepción de comandos y la publicación de telemetría.
11. Traduce comandos MQTT a líneas JSONL.
12. Correlaciona resultados del núcleo C mediante `commandId`.
13. Publica resultados MQTT con QoS 1.
14. Limpia listeners y temporizadores al cerrar el proceso.

La suscripción a `commands` ocurre después de confirmar tanto la
configuración inicial como la restauración energética.

La configuración se entrega al proceso C antes de su primer ciclo:
no se implementa mediante órdenes JSONL posteriores al arranque.

## 4. Contrato MQTT de entrada

Topic:

    homelab/v1/devices/{deviceId}/commands

Payload v1:

    {
      "protocolVersion": 1,
      "commandId": "00000000-0000-4000-8000-000000000003",
      "commandType": "SET_TARGET_TEMPERATURE",
      "value": 25
    }

El payload se valida mediante `deviceCommandMessageSchema`.

Reglas:

- Objeto JSON estricto.
- `protocolVersion` debe ser 1.
- `commandId` debe ser UUID.
- `commandType` debe ser una cadena no vacía de hasta 80 caracteres.
- `value` debe ser un valor JSON válido.
- El tamaño debe ser mayor que cero y no superar 8192 bytes.

Los mensajes JSON malformados, los contratos inválidos y los mensajes que
superan el límite se rechazan antes de transmitirlos al núcleo C.

## 5. Comandos soportados

| Tipo | Valor | Capacidad reportada |
|---|---|---|
| `SET_TARGET_TEMPERATURE` | number | `TARGET_TEMPERATURE` |
| `SET_THERMOSTAT_MODE` | `AUTO` o `MANUAL` | `THERMOSTAT_MODE` |
| `SET_RELAY` | boolean | `RELAY_OUTPUT` |

El núcleo C conserva las reglas de control y seguridad:

- El relé solo puede controlarse en modo `MANUAL`.
- La activación está protegida ante fallas del sensor.
- La temperatura objetivo debe respetar los límites de configuración.

Los comandos desconocidos se rechazan con `UNSUPPORTED_COMMAND`, sin
ejecutar una modificación de estado.

## 6. Protocolo JSONL

El bridge transmite los comandos por la entrada estándar del proceso C:

    command <commandId> <commandType> <value>

Ejemplos:

    command 00000000-0000-4000-8000-000000000003 SET_TARGET_TEMPERATURE 25
    command 00000000-0000-4000-8000-000000000004 SET_THERMOSTAT_MODE MANUAL
    command 00000000-0000-4000-8000-000000000005 SET_RELAY true

El núcleo C emite eventos `command-result` en JSONL. El bridge valida
el evento, correlaciona el identificador, comprueba la capacidad y publica
el resultado MQTT.

Las instantáneas JSONL continúan siendo procesadas para producir telemetría.

## 7. Contrato MQTT de resultados

Topic:

    homelab/v1/devices/{deviceId}/command-results

Payload:

    {
      "protocolVersion": 1,
      "commandId": "00000000-0000-4000-8000-000000000003",
      "deviceId": "00000000-0000-4000-8000-000000000001",
      "status": "ACKNOWLEDGED",
      "capabilityCode": "TARGET_TEMPERATURE",
      "reportedValue": 25,
      "errorCode": null,
      "completedAt": "2026-12-06T19:32:51.203Z"
    }

Estados:

- `ACKNOWLEDGED`: el núcleo C confirmó la operación.
- `FAILED`: la operación fue rechazada o no pudo completarse.

Reglas:

- El resultado conserva el `commandId` de la solicitud.
- Incluye el `deviceId`.
- `ACKNOWLEDGED` requiere `errorCode: null`.
- `FAILED` requiere un código de error.
- La publicación utiliza QoS 1 y `retain: false`.

El PUBACK confirma la recepción MQTT por parte del broker. No sustituye
la confirmación de ejecución producida por el núcleo C.

## 8. Correlación, deduplicación y límites

El bridge mantiene un mapa de comandos pendientes:

    commandId -> capabilityCode + timeout

Configuración:

| Parámetro | Valor |
|---|---:|
| Tamaño máximo del payload | 8192 bytes |
| Máximo de comandos pendientes | 64 |
| Timeout por comando | 15000 ms |
| Identificadores completados retenidos | 1000 |

Comportamiento:

- Si un `commandId` ya está pendiente, se ignora la nueva publicación.
- Si ya fue completado recientemente, se ignora la publicación duplicada.
- Si se alcanza el límite de pendientes, se publica `DEVICE_BUSY`.
- Si el núcleo no responde dentro de 15 segundos, se publica `COMMAND_TIMEOUT`.
- Un resultado tardío sin comando pendiente se ignora.
- Una capacidad inesperada produce `RESULT_CAPABILITY_MISMATCH`.

La colección de identificadores completados es volátil, limitada a los
últimos 1000 y se pierde al reiniciar el bridge. No constituye idempotencia
persistente del sistema.

La integración con el ciclo de vida persistente de `commands` y
`command_events` continúa pendiente.

## 9. Códigos de error observados

| Código | Descripción |
|---|---|
| `INVALID_VALUE` | Valor rechazado por el núcleo C |
| `MODE_REQUIRED` | La operación requiere modo MANUAL |
| `SENSOR_INTERLOCK` | Interbloqueo asociado al sensor |
| `UNSUPPORTED_COMMAND` | Tipo de comando no soportado |
| `DEVICE_BUSY` | Límite de comandos pendientes alcanzado |
| `COMMAND_TIMEOUT` | El núcleo no respondió dentro del plazo |
| `SIMULATOR_UNAVAILABLE` | El proceso C no está disponible |
| `RESULT_CAPABILITY_MISMATCH` | Capacidad del resultado inesperada |

## 10. Continuidad energética y restauración de configuración

### 10.1. Restauración de energía

El bridge recupera el valor persistido de `ELECTRIC_ENERGY` para el
dispositivo desde PostgreSQL.

El repositorio valida que exista exactamente una capacidad activa
`ELECTRIC_ENERGY`, que sea numérica, que la unidad sea kWh y que el estado
reportado sea válido y consistente.

Si no existe un valor reportado previo y tampoco una fecha de reporte,
el valor inicial es cero.

El proceso C comienza con una instantánea inicial de cero. El bridge
envía después la orden de restauración energética y espera una segunda
instantánea que confirme el valor recuperado.

Solo después de esa confirmación se habilita la suscripción a comandos
y comienza el reloj energético monotónico.

La energía acumulada aumenta cuando el relé del simulador está activo.
Con el relé apagado no se agrega consumo.

### 10.2. Restauración de la configuración del termostato

Antes de iniciar el proceso C, el bridge consulta las capacidades
activas `TARGET_TEMPERATURE` y `THERMOSTAT_MODE` de CTRL-HL01.

La recuperación utiliza:

- `reported_value`: último valor confirmado por el dispositivo.
- `reported_at`: fecha que acredita la existencia del reporte.

No se utiliza `desired_value`. Una orden solicitada o pendiente no
debe convertirse automáticamente en configuración efectiva al reiniciar.

La consulta exige exactamente una capacidad activa de cada tipo,
con sus definiciones correctas:

| Capacidad | Tipo | Unidad |
|---|---|---|
| `TARGET_TEMPERATURE` | NUMBER | °C |
| `THERMOSTAT_MODE` | STRING | Sin unidad |

Reglas de recuperación:

- Si ambas capacidades no tienen reporte previo, se usan 24 °C y AUTO.
- Si ambas tienen reportes confirmados y válidos, se recuperan sus valores.
- Si solo una tiene reporte, el arranque se rechaza.
- Si `reported_value` y `reported_at` son inconsistentes, el arranque
  se rechaza.
- Los valores fuera de rango y los modos diferentes de AUTO/MANUAL
  se rechazan.

El rango admitido para el setpoint es de -39 a 124 °C, compatible con
el diferencial de 1 °C utilizado por CTRL-HL01.

El bridge inicia el simulador mediante:

- `--initial-target-temperature <celsius>`
- `--initial-mode AUTO|MANUAL`

El primer snapshot debe coincidir con el setpoint y el modo recuperados.
En MANUAL, además, el bridge exige `relayOn = false` y potencia cero.

El relé anterior no se restaura desde PostgreSQL. El controlador solicita
OFF durante su inicialización y después ejecuta el primer ciclo:

- En MANUAL permanece apagado hasta recibir una nueva orden explícita.
- En AUTO puede activarse inmediatamente si la temperatura actual
  alcanza el umbral configurado.

### 10.3. Verificación DRY-RUN

`--dry-run --restore-from-db` permite comprobar la recuperación leyendo
PostgreSQL, sin abrir una conexión MQTT ni publicar telemetría.

El simulador y el reloj energético funcionan en memoria durante la
prueba, pero no se persisten las mediciones generadas.

Se verificaron los dos modos:

- AUTO: PostgreSQL entregó 21 °C y AUTO; con 22 °C simulados, el primer
  ciclo activó el relé según el umbral superior.
- MANUAL: PostgreSQL entregó 21 °C y MANUAL; el primer snapshot confirmó
  relé apagado, 0 W y estado IDLE.

La prueba MANUAL utilizó un cambio temporal y controlado de los valores
persistidos. Al finalizar se restauraron y compararon exactamente
los valores y timestamps originales.

## 11. Seguridad y operación

El bridge utiliza la identidad MQTT del dispositivo, cargada desde un
archivo privado de credenciales. Los archivos de contraseñas no deben
mostrarse ni versionarse.

Las ACL del broker deben restringir el acceso de cada identidad a los
topics correspondientes.

La configuración utiliza MQTT 3.1.1. El módulo de conexión actual no
configura TLS. El transporte cifrado continúa siendo un requisito para
desplegar esta configuración en redes no confiables.

El bridge puede reconectar automáticamente y mantiene habilitada la
resuscripción.

Al cerrar el proceso, los temporizadores y listeners se limpian. Los
comandos pendientes se retiran de memoria. No se informa que hayan sido
ejecutados ni se publica un resultado artificial para ellos.

La reconciliación persistente deberá resolver esos casos cuando se
implemente el ciclo de vida de negocio.

## 12. Ejecución en desarrollo

Ejecutar desde el backend:

    DATABASE_NAME=homelab_test NODE_ENV=test npm run device:run-ctrl-hl01

Por defecto utiliza:

    /media/juanjo/Zorin_Disco/Proyectos/CTRL-HL01/build/native_controller_jsonl

Para pruebas controladas puede seleccionarse un simulador alternativo:

    CTRL_HL01_SIMULATOR_PATH=/ruta/al/simulador \
    DATABASE_NAME=homelab_test NODE_ENV=test \
    npm run device:run-ctrl-hl01

No iniciar dos procesos simultáneos con la misma identidad MQTT del
dispositivo.

## 13. Verificaciones realizadas

Las pruebas originales del bridge se ejecutaron contra Mosquitto y el
simulador nativo Linux, utilizando `homelab_test`. No se utilizó la base
`homelab` ni se probó hardware físico.

| Escenario | Resultado observado |
|---|---|
| SET_TARGET_TEMPERATURE a 25 y luego a 24 | ACKNOWLEDGED |
| Cambio de modo a MANUAL y regreso a AUTO | ACKNOWLEDGED |
| Activación y desactivación del relé en MANUAL | ACKNOWLEDGED |
| Activación del relé en AUTO | FAILED / MODE_REQUIRED |
| Temperatura objetivo 124.5 | FAILED / INVALID_VALUE; se conservó 25 |
| Comando desconocido | FAILED / UNSUPPORTED_COMMAND |
| Duplicado de un comando completado | Una sola ejecución y un resultado |
| Dos publicaciones simultáneas del mismo identificador | Una sola ejecución y un resultado |
| JSON malformado | Rechazado |
| Contrato MQTT incompleto | Rechazado |
| Payload de 8193 bytes | Rechazado |
| Lote de 512 comandos desconocidos | 441 DEVICE_BUSY, 71 UNSUPPORTED_COMMAND, 0 inesperados |
| Simulador que no responde | FAILED / COMMAND_TIMEOUT después de 15 segundos |
| Restauración del simulador C original | Correcta; 12.5 kWh recuperados |
| Comando final al simulador C original | ACKNOWLEDGED; objetivo 24 |

Las verificaciones adicionales de restauración de configuración se
realizaron el 10 de diciembre de 2026:

| Escenario | Resultado |
|---|---|
| Carga AUTO desde PostgreSQL en DRY-RUN | 21 °C y AUTO recuperados |
| Primer ciclo AUTO | Relé ON a 22 °C con umbral superior de 22 °C |
| Restauración de energía en AUTO | 0.558235712 kWh confirmados |
| Carga MANUAL desde PostgreSQL en DRY-RUN | 21 °C y MANUAL recuperados |
| Primer snapshot MANUAL | Relé OFF, 0 W e IDLE |
| Restauración de energía en MANUAL | 0.558235712 kWh confirmados |
| Finalización MANUAL | Simulador detenido mediante SIGINT |
| Restauración de la base tras prueba MANUAL | Valores y timestamps originales coincidentes exactamente |

La prueba MANUAL del bridge preparó temporalmente el modo en PostgreSQL
después de respaldar ambos registros. El bridge leyó esos datos en
DRY-RUN y, al terminar, los valores originales fueron restaurados
y comparados con el respaldo.

El modo DRY-RUN no publicó telemetría en Mosquitto ni persistió las
mediciones generadas.

Los valores observados en la prueba de saturación dependen de la
planificación y velocidad de procesamiento. La condición estable es que
todos los resultados se clasifiquen correctamente, sin resultados
inesperados.

La prueba de timeout utilizó un simulador auxiliar temporal en `/tmp`
que emitía instantáneas válidas y omitía deliberadamente la respuesta
de comando.

El ejecutable C original fue restaurado y probado después de esa
verificación.

Todos los resultados de control descritos aquí corresponden al
simulador Linux, no al accionamiento de relés físicos.

## 14. Alcance pendiente

La API HTTP de comandos, la persistencia de `commands` y
`command_events`, y el procesamiento persistente de resultados
ya forman parte de la implementación del backend y no deben
considerarse pendientes.

La restauración de energía y de la configuración confirmada del
termostato también está implementada y verificada con el simulador
Linux.

Continúan pendientes:

- Reconciliación de comandos enviados cuyo resultado quedó incierto
  durante un reinicio o pérdida de comunicación.
- Mensajes de disponibilidad y Last Will and Testament.
- Canal independiente para estado reportado.
- Identificadores de arranque y secuencias para ordenar telemetría
  entre reinicios.
- Transporte MQTT cifrado (TLS) para redes no confiables.
- Validación sobre STM32, ESP32 o relés físicos.

Thermostat Core continúa siendo la autoridad sobre las reglas de control
y la seguridad de las salidas. La restauración de configuración no
sustituye los interbloqueos que deberán aplicar los adaptadores físicos.
