# HomeLab — Contrato MQTT

## 1. Propósito y estado de implementación

Este documento describe el protocolo MQTT implementado actualmente
en HomeLab Backend.

Distingue el comportamiento funcional del backend de las capacidades
del protocolo previstas para futuras integraciones con CTRL-HL01.

El transporte MQTT es independiente de la implementación de Thermostat Core.

El STM32 sigue siendo responsable del control del termostato y de la
activación física de los relés. El gateway ESP32 transporta los mensajes
entre el controlador y MQTT. El simulador nativo para Linux puede
implementar un adaptador equivalente para las pruebas de integración.

### Implementación actual

| Capacidad | Estado |
|---|---|
| Recepción y persistencia de telemetría | Implementado |
| Protocolos de telemetría v1 y v2 | Implementado |
| Suscripción QoS 1 para telemetría | Implementado |
| Idempotencia de telemetría v2 | Implementado |
| Generador de topics para comandos | Implementado |
| Esquema de comandos de dispositivos v1 | Implementado |
| Bridge MQTT de comandos CTRL-HL01 | Implementado |
| Comunicación JSONL entre TypeScript y el núcleo C | Implementado |
| Publicación MQTT de resultados QoS 1 | Implementado |
| API HTTP autenticada y autorizada para comandos | Implementado |
| Persistencia de `commands` y `command_events` | Implementado |
| Procesamiento persistente de resultados del dispositivo | Implementado |
| Restauración energética desde PostgreSQL | Implementado |
| Restauración de setpoint y modo desde valores reportados | Implementado |
| Validación del primer snapshot de inicialización | Implementado |
| Deduplicación local de comandos pendientes y completados | Implementado en memoria |
| Límite de comandos pendientes y timeout | Implementado |
| Reconciliación de comandos con resultado incierto tras reinicios | Pendiente |
| Mensajes de disponibilidad y Last Will | Pendiente |
| Canal independiente de estado reportado | Pendiente |

La API HTTP de comandos valida autorización, solicita órdenes mediante
el servicio de aplicación y persiste su ciclo de vida. El bridge
transporta las órdenes por MQTT, recibe la respuesta del controlador
y publica el resultado. El consumidor del backend procesa el resultado
y actualiza el estado persistido correspondiente.

El namespace de topics MQTT utiliza actualmente `homelab/v1`, mientras
que los payloads de telemetría admiten las versiones de protocolo 1 y 2.

La versión del namespace de topics y la versión del protocolo del payload
son conceptos independientes.

## 2. Transporte

Las conexiones MQTT del backend utilizan actualmente:

- MQTT 3.1.1.
- Payloads JSON codificados en UTF-8.
- Keepalive de 30 segundos.
- Suscripción de telemetría con QoS 1.
- Sesión persistente para el backend.
- Reconexión automática mediante los valores configurados en el entorno.
- Resuscripción automática habilitada.
- Encolado de mensajes QoS 0 deshabilitado.

El consumidor de telemetría del backend se suscribe a:

    homelab/v1/devices/+/telemetry

El consumidor verifica que el broker conceda la suscripción con QoS 1.

QoS 1 proporciona entrega al menos una vez. Por lo tanto, un mismo
mensaje puede recibirse más de una vez.

La conexión del backend utiliza una sesión MQTT persistente
(`clean: false`).

La conexión del provisionador utiliza una sesión limpia
(`clean: true`).

El módulo de conexiones configura actualmente el protocolo `mqtt`
y no configura TLS. TLS deberá incorporarse antes de utilizar esta
configuración de conexión en una red de producción no confiable.

Un PUBACK del broker confirma la entrega MQTT. No demuestra que un
controlador haya ejecutado un comando ni que un relé físico haya
cambiado de estado.

## 3. Jerarquía de topics

La raíz actual es:

    homelab/v1/devices/{deviceId}

Los canales implementados son:

    homelab/v1/devices/{deviceId}/telemetry
    homelab/v1/devices/{deviceId}/commands
    homelab/v1/devices/{deviceId}/command-results

`deviceId` debe ser un UUID válido.

Responsabilidades:

- `telemetry`: recepción y procesamiento de mediciones.
- `commands`: recepción de órdenes por el bridge CTRL-HL01.
- `command-results`: publicación de resultados producidos por el núcleo C o por el bridge.

El bridge se suscribe a `commands` después de confirmar la restauración energética. Publica resultados en `command-results` con QoS 1.

Los siguientes canales todavía no están implementados:

    homelab/v1/devices/{deviceId}/availability
    homelab/v1/devices/{deviceId}/state

Los resultados MQTT se integran con el ciclo de vida persistido de comandos del backend. El consumidor procesa las respuestas del dispositivo y registra las transiciones correspondientes en `commands` y `command_events`.

## 4. Mensajes de telemetría

### 4.1 Estructura común de las mediciones

Los mensajes de telemetría contienen entre 1 y 100 mediciones.

Cada medición tiene la siguiente estructura:

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| capabilityCode | string | Sí | Identificador de la capacidad registrada |
| instanceKey | string | No | Instancia de la capacidad; por defecto `default` |
| value | Valor JSON | Sí | Valor de la medición |

`capabilityCode` se normaliza eliminando espacios al principio y al
final, y debe contener entre 1 y 50 caracteres.

`instanceKey` se normaliza eliminando espacios al principio y al final,
y debe contener entre 1 y 80 caracteres.

Los tipos de valores admitidos son:

- String.
- Número finito.
- Boolean.
- Null.
- Array JSON.
- Objeto JSON.

El backend valida la capacidad, el tipo de valor, la pertenencia del
dispositivo y la configuración registrada antes de persistir la telemetría.

El backend determina el origen de la telemetría (`SIMULATED` o `PHYSICAL`)
a partir del registro y la configuración del dispositivo.

El origen no forma parte del payload de telemetría aceptado cuando
es enviado por un dispositivo.

### 4.2 Protocolo de telemetría v1

El protocolo v1 admite la siguiente estructura:

| Campo | Tipo | Obligatorio |
|---|---|---|
| protocolVersion | Entero, valor 1 | Sí |
| deviceId | UUID | Sí |
| measuredAt | Fecha y hora con offset | No |
| measurements | Array de 1 a 100 elementos | Sí |

Ejemplo:

    {
      "protocolVersion": 1,
      "deviceId": "00000000-0000-4000-8000-000000000001",
      "measuredAt": "2026-12-04T12:00:05.000Z",
      "measurements": [
        {
          "capabilityCode": "TEMPERATURE",
          "value": 22.5
        },
        {
          "capabilityCode": "HUMIDITY",
          "value": 48.0
        }
      ]
    }

El protocolo v1 no requiere un campo `messageId`.

Como QoS 1 puede volver a entregar un mensaje y v1 no dispone de un
identificador de mensaje, la ruta de ingesta actual de v1 no proporciona
idempotencia a nivel de mensaje.

### 4.3 Protocolo de telemetría v2

El protocolo v2 admite la misma estructura que v1, con un campo adicional
obligatorio:

| Campo | Tipo | Obligatorio |
|---|---|---|
| messageId | UUID | Sí |

Ejemplo:

    {
      "protocolVersion": 2,
      "messageId": "00000000-0000-4000-8000-000000000002",
      "deviceId": "00000000-0000-4000-8000-000000000001",
      "measuredAt": "2026-12-04T12:00:05.000Z",
      "measurements": [
        {
          "capabilityCode": "TEMPERATURE",
          "value": 22.5
        }
      ]
    }

El backend utiliza `messageId` y un hash SHA-256 del payload para
detectar mensajes duplicados.

El registro de recepción se persiste dentro de la misma transacción
que los datos de telemetría.

Para un mensaje recibido previamente:

- Mismo identificador de dispositivo, identificador de mensaje y hash
  del payload: se considera duplicado.
- Mismo identificador de dispositivo e identificador de mensaje, pero
  distinto hash del payload: se rechaza como conflicto de identificador.

Un mensaje duplicado no genera mediciones adicionales ni repite las
actualizaciones de estado asociadas al dispositivo.

El hash se calcula a partir de los bytes originales del payload MQTT,
antes de realizar el análisis JSON.

Por lo tanto, las retransmisiones deben conservar exactamente los
mismos bytes del payload serializado.

Cambiar espacios en blanco, orden de propiedades u otros detalles
de serialización puede generar un hash diferente, incluso cuando los
valores JSON resultantes sean semánticamente equivalentes.

El comportamiento actual de v2 no realiza una serialización JSON
canónica.

## 5. Procesamiento y validación de telemetría

Para cada mensaje de telemetría recibido, el backend:

1. Valida el topic MQTT y extrae el UUID del dispositivo.
2. Comprueba que el payload no esté vacío y que respete el límite
   de tamaño configurado.
3. Analiza el payload JSON codificado en UTF-8.
4. Valida el payload contra los esquemas de telemetría admitidos.
5. Verifica que el `deviceId` del payload coincida con el identificador
   del dispositivo presente en el topic.
6. Valida el dispositivo registrado, sus capacidades y los tipos de
   las mediciones.
7. Persiste la telemetría y los cambios de estado asociados dentro
   de una transacción.

`measuredAt` representa la fecha y hora de medición proporcionada
por el dispositivo.

Si se omite, el servicio de ingesta utiliza el momento de recepción.

`receivedAt` es asignado por el backend.

Los topics inválidos, JSON malformados, esquemas inválidos, diferencias
entre la identidad del topic y el payload, y errores de validación de
la aplicación se contabilizan como mensajes rechazados.

Los errores transitorios de procesamiento se reintentan hasta alcanzar
tres intentos, utilizando una espera exponencial.

Los errores que persisten después de los reintentos se informan como
fallas de procesamiento.

El consumidor mantiene las siguientes métricas:

- `receivedMessages`
- `persistedMessages`
- `duplicateMessages`
- `rejectedMessages`
- `processingFailures`

El consumidor controla el reconocimiento de mensajes MQTT alrededor
de su proceso de procesamiento asíncrono.

Un reconocimiento MQTT exitoso no debe interpretarse como prueba de
ejecución física por parte del controlador.

## 6. Mensajes de comandos

El bridge CTRL-HL01 recibe comandos desde:

    homelab/v1/devices/{deviceId}/commands

El esquema de comandos admite la versión 1:

| Campo | Tipo | Obligatorio |
|---|---|---|
| protocolVersion | Entero, valor 1 | Sí |
| commandId | UUID | Sí |
| commandType | string | Sí |
| value | Valor JSON | Sí |

`commandType` se normaliza eliminando espacios al principio y al final, y debe contener entre 1 y 80 caracteres.

Ejemplo:

    {
      "protocolVersion": 1,
      "commandId": "00000000-0000-4000-8000-000000000003",
      "commandType": "SET_TARGET_TEMPERATURE",
      "value": 25
    }

El esquema es estricto y rechaza propiedades inesperadas.

### 6.1 Comandos soportados

| commandType | Tipo de value | Capacidad reportada |
|---|---|---|
| SET_TARGET_TEMPERATURE | number | TARGET_TEMPERATURE |
| SET_THERMOSTAT_MODE | AUTO o MANUAL | THERMOSTAT_MODE |
| SET_RELAY | boolean | RELAY_OUTPUT |

Para `SET_RELAY`, el resultado informa la capacidad `RELAY_OUTPUT`, correspondiente al estado reportado del relé.

El núcleo C conserva las reglas de control y seguridad. Rechaza la activación del relé cuando el modo no permite su control manual y aplica las protecciones asociadas al sensor.

Los tipos desconocidos se traducen a una solicitud `UNSUPPORTED_COMMAND` para el núcleo C, sin modificar el estado del simulador.

### 6.2 Validación y admisión de comandos

Antes de enviar un comando al núcleo C, el bridge:

1. Comprueba que el mensaje provenga del topic exacto del dispositivo.
2. Rechaza payloads vacíos o mayores de 8192 bytes.
3. Analiza el JSON.
4. Valida el contrato mediante Zod.
5. Comprueba si el `commandId` ya está pendiente o fue completado.
6. Rechaza nuevos comandos cuando existen 64 comandos pendientes.
7. Registra el comando como pendiente y configura su timeout.
8. Envía la orden al proceso C mediante JSONL.

Los duplicados pendientes y los duplicados completados se ignoran.

El bridge mantiene en memoria hasta 1000 identificadores completados.

El límite de comandos pendientes simultáneos es 64. Cuando se alcanza, se publica `DEVICE_BUSY`.

El timeout de respuesta del núcleo C es de 15000 ms. Cuando expira, el bridge retira el comando de pendientes y publica `COMMAND_TIMEOUT`.

La deduplicación es local y volátil. Se pierde al reiniciar el bridge y no sustituye la idempotencia persistente del backend.

### 6.3 Comunicación JSONL con el núcleo C

El bridge escribe los comandos en la entrada estándar del simulador nativo:

    command <commandId> <commandType> <value>

Ejemplos:

    command 00000000-0000-4000-8000-000000000003 SET_TARGET_TEMPERATURE 25
    command 00000000-0000-4000-8000-000000000004 SET_THERMOSTAT_MODE MANUAL
    command 00000000-0000-4000-8000-000000000005 SET_RELAY true

El núcleo C emite eventos JSONL `command-result`, correlacionados mediante `commandId`, y continúa emitiendo instantáneas del simulador.

El bridge valida el resultado, verifica la correlación y comprueba que la capacidad coincida con la esperada.

Los resultados tardíos o sin un comando pendiente se ignoran.

### 6.4 Resultados de comandos

Los resultados se publican en:

    homelab/v1/devices/{deviceId}/command-results

El contrato v1 contiene:

| Campo | Tipo | Obligatorio |
|---|---|---|
| protocolVersion | Entero, valor 1 | Sí |
| commandId | UUID | Sí |
| deviceId | UUID | Sí |
| status | ACKNOWLEDGED o FAILED | Sí |
| capabilityCode | string o null | Sí |
| reportedValue | Valor JSON | Sí |
| errorCode | string o null | Sí |
| completedAt | Fecha y hora con offset | Sí |

Ejemplo exitoso:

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

Ejemplo rechazado:

    {
      "protocolVersion": 1,
      "commandId": "00000000-0000-4000-8000-000000000004",
      "deviceId": "00000000-0000-4000-8000-000000000001",
      "status": "FAILED",
      "capabilityCode": "RELAY_OUTPUT",
      "reportedValue": false,
      "errorCode": "MODE_REQUIRED",
      "completedAt": "2026-12-06T19:38:02.357Z"
    }

Reglas:

- `ACKNOWLEDGED` requiere `errorCode: null`.
- `FAILED` requiere un código de error.
- El resultado conserva el `commandId` y `deviceId` esperados.
- La publicación utiliza QoS 1 y `retain: false`.

El PUBACK confirma la recepción MQTT por parte del broker. No sustituye la confirmación de ejecución producida por el núcleo C.

### 6.5 Códigos de error observados

| Código | Significado |
|---|---|
| INVALID_VALUE | Valor rechazado por el núcleo C |
| MODE_REQUIRED | Se requiere modo MANUAL |
| SENSOR_INTERLOCK | Protección asociada al sensor |
| UNSUPPORTED_COMMAND | Tipo de comando no soportado |
| DEVICE_BUSY | Límite de comandos pendientes alcanzado |
| COMMAND_TIMEOUT | El núcleo C no respondió dentro del plazo |
| SIMULATOR_UNAVAILABLE | Proceso C no disponible |
| RESULT_CAPABILITY_MISMATCH | Capacidad del resultado inesperada |

### 6.6 Alcance de la implementación

El bridge implementa la recepción, validación, distribución al simulador C y publicación MQTT de resultados.

La API HTTP de comandos está integrada con autenticación y autorización del usuario. El backend persiste las solicitudes y sus eventos en `commands` y `command_events`. El consumidor de resultados MQTT procesa las respuestas del dispositivo y actualiza el ciclo de vida persistido. La reconciliación de comandos cuyo resultado queda incierto durante un reinicio continúa pendiente.

El transporte MQTT de comandos está implementado. El ciclo de vida de negocio de los comandos en el backend sigue pendiente.

La arquitectura, operación y pruebas del bridge se describen en [docs/ctrl-hl01-mqtt-bridge.md](ctrl-hl01-mqtt-bridge.md).

## 7. Comportamiento estricto de los esquemas

Los esquemas de telemetría v1, telemetría v2, mediciones y comandos
utilizan validación estricta de objetos.

Los campos inesperados son rechazados.

Se rechazan las versiones de protocolo desconocidas, UUID inválidos,
estructuras de mediciones inválidas, tipos de datos incorrectos
e identidades de dispositivos no válidas.

El namespace de topics continúa siendo `homelab/v1` para ambas
versiones de payload de telemetría admitidas actualmente por el backend.

Cualquier cambio incompatible futuro en la jerarquía de topics o en el
protocolo de mensajes deberá versionarse e introducirse deliberadamente.

La versión del namespace de topics no debe confundirse con el campo
`protocolVersion` del payload.

## 8. Seguridad y requisitos operativos

El backend utiliza identidades MQTT separadas para la conexión del
backend y la conexión del provisionador.

Las credenciales MQTT se cargan desde archivos de contraseñas
configurados en el entorno, en lugar de estar incorporadas en el
código fuente de la aplicación.

El aprovisionamiento de dispositivos y la autorización del broker
deben restringir el acceso de cada dispositivo a los topics que
tenga asignados.

El despliegue de producción debe proporcionar transporte MQTT
autenticado y cifrado.

TLS no está configurado en el módulo actual de conexiones y continúa
siendo un requisito para el despliegue.

## 9. Integración CTRL-HL01 y responsabilidades

La integración actual utiliza un bridge ejecutado como proceso independiente del servidor HTTP.

El bridge conecta el dispositivo registrado con el broker MQTT y lanza el simulador nativo Linux CTRL-HL01, que utiliza Thermostat Core escrito en C.

Flujo de comandos:

    MQTT commands
        |
        v
    Bridge TypeScript
        |
        | JSONL por stdin
        v
    CTRL-HL01 nativo en C
        |
        | command-result y snapshots JSONL por stdout
        v
    Bridge TypeScript
        |
        | MQTT QoS 1
        v
    MQTT command-results

El flujo de telemetría continúa mediante el topic `telemetry` y el consumidor MQTT del backend.

### Restauración energética y configuración del termostato

El bridge recupera el estado de `ELECTRIC_ENERGY` desde PostgreSQL.

El valor persistido se valida y se transmite al simulador mediante una
orden JSONL de restauración.

El bridge espera una instantánea que confirme el acumulado antes de
habilitar la recepción de comandos y comenzar el reloj energético.

La energía se integra utilizando tiempo monotónico. El simulador acumula
consumo cuando su relé está activo.

### Restauración de la configuración inicial

Antes de crear el proceso C, el bridge recupera las capacidades
`TARGET_TEMPERATURE` y `THERMOSTAT_MODE` desde PostgreSQL.

La fuente de verdad para el arranque es el último `reported_value`
confirmado, acompañado de `reported_at`. No se utiliza `desired_value`.

El repositorio exige exactamente una capacidad activa de cada tipo,
valida sus definiciones y comprueba la consistencia de los reportes.

Si ambas capacidades todavía no tienen reportes, se utilizan los
valores iniciales 24 °C y AUTO. Si existe un estado parcial,
inconsistente o fuera de rango, el bridge rechaza el arranque.

El bridge pasa el setpoint y el modo como argumentos al proceso C,
por lo que la configuración está disponible antes del primer ciclo.

El primer snapshot se valida contra los valores recuperados.
El relé no se restaura desde la base de datos:

- El controlador solicita OFF durante su inicialización.
- En MANUAL, el relé permanece apagado y requiere una nueva orden.
- En AUTO, el controlador evalúa el sensor y puede activar el relé
  en el primer ciclo si la histéresis lo determina.

La restauración de la energía se confirma mediante un snapshot
posterior. La suscripción a comandos y la publicación de telemetría
solo se habilitan después de confirmar la restauración energética.

### Responsabilidades

Thermostat Core conserva la responsabilidad de:

- Validar sensores y configuración.
- Gestionar los modos AUTO y MANUAL.
- Aplicar histéresis.
- Determinar el estado del termostato.
- Aplicar interbloqueos y estados seguros.
- Decidir si una operación sobre el relé es admisible.

El bridge transporta comandos y resultados. No reemplaza las decisiones de control del núcleo.

La integración probada utiliza el simulador nativo Linux. No representa una prueba del hardware STM32, del gateway ESP32 ni de la conmutación de un relé físico.

### Capacidades todavía pendientes

- Reconciliación de comandos cuyo resultado quedó incierto después
  de reinicios o pérdida de comunicación.
- Mensajes de disponibilidad y Last Will and Testament.
- Canal independiente para estado reportado.
- Identificadores de arranque y secuencias para ordenar telemetría
  entre reinicios.
- Transporte MQTT cifrado mediante TLS para redes no confiables.
- Validación integral sobre el hardware STM32, el gateway ESP32-S3
  y los relés físicos.

El backend y el gateway no deben sustituir el control local del
dispositivo físico.

Consultar `docs/ctrl-hl01-mqtt-bridge.md` para la documentación
operativa y la matriz de verificaciones.
