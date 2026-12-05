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
| Recepción de telemetría de dispositivos | Implementado |
| Protocolo de payload de telemetría v1 | Implementado |
| Protocolo de payload de telemetría v2 | Implementado |
| Suscripción QoS 1 para telemetría | Implementado |
| Idempotencia de telemetría v2 | Implementado |
| Generador de topics para comandos | Implementado |
| Esquema de comandos de dispositivos v1 | Implementado |
| Ejecución y distribución de comandos | No implementado en el backend |
| Mensajes de disponibilidad | No implementado |
| Mensajes de estado reportado por el controlador | No implementado |
| Procesamiento de resultados de comandos | No implementado |
| Integración del ciclo de vida de comandos | No implementado |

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

La raíz actual de los topics es:

    homelab/v1/devices/{deviceId}

El backend define los siguientes canales para cada dispositivo:

    homelab/v1/devices/{deviceId}/telemetry
    homelab/v1/devices/{deviceId}/commands

`deviceId` debe ser un UUID válido.

Actualmente, el backend se suscribe al canal de telemetría.

El generador del topic de comandos y el esquema de payload de comandos
están implementados, pero todavía no se implementaron la distribución
de comandos ni el procesamiento de sus resultados.

Los siguientes topics pertenecen al protocolo previsto para el sistema
completo y todavía no están implementados en el backend:

    homelab/v1/devices/{deviceId}/availability
    homelab/v1/devices/{deviceId}/state
    homelab/v1/devices/{deviceId}/command-results

No debe asumirse que estos canales son publicados o consumidos
actualmente por el backend.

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

El backend define actualmente el siguiente topic para comandos:

    homelab/v1/devices/{deviceId}/commands

El esquema de comandos admite actualmente la versión 1 del protocolo:

| Campo | Tipo | Obligatorio |
|---|---|---|
| protocolVersion | Entero, valor 1 | Sí |
| commandId | UUID | Sí |
| commandType | string | Sí |
| value | Valor JSON | Sí |

`commandType` se normaliza eliminando espacios al principio y al final,
y debe contener entre 1 y 80 caracteres.

Ejemplo de un payload aceptado por el esquema actual:

    {
      "protocolVersion": 1,
      "commandId": "00000000-0000-4000-8000-000000000003",
      "commandType": "SET_MODE",
      "value": "AUTO"
    }

El esquema actual no define una lista enumerada de tipos de comandos.

Valida `commandType` como una cadena no vacía que respeta el límite
de longitud configurado.

El esquema actual de comandos no incluye `deviceId`, `deviceKey`,
`issuedAt`, `expiresAt` ni un resultado de ejecución.

El backend todavía no implementa la distribución de comandos,
su vencimiento, la confirmación de ejecución por parte del controlador
ni el procesamiento de resultados de comandos.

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

## 9. Integración prevista con CTRL-HL01

Las siguientes capacidades pertenecen al diseño general del sistema
HomeLab, pero todavía no forman parte de la implementación MQTT actual
del backend:

- Mensajes de disponibilidad y Last Will and Testament.
- Instantáneas del estado reportado por el controlador.
- Mensajes de resultados de comandos.
- Transiciones del ciclo de vida de comandos y persistencia de eventos.
- Vencimiento y cancelación de comandos.
- Metadatos `bootId` y `sequence` para ordenar mensajes por arranque.
- Campo `occurredAt` en el envelope originado por el dispositivo.
- Mapeo completo de capacidades del estado del controlador.

Thermostat Core sigue siendo responsable de:

- Validación de sensores.
- Modos de funcionamiento AUTO y MANUAL.
- Histéresis.
- Estado seguro de las salidas.
- Reporte de fallas.
- Decisiones finales de activación de relés.

El gateway ESP32 y el backend no deben activar de manera independiente
el relé físico.

Las fallas de comunicación no deben interrumpir el funcionamiento
local del controlador.

Estas capacidades previstas deberán implementarse y verificarse antes
de considerarse partes activas del contrato MQTT.
