# API HTTP de consulta

## 1. Propósito

La API HTTP de consulta permite recuperar los hogares autorizados de un usuario, sus espacios, dispositivos, capacidades y mediciones almacenadas en PostgreSQL.

Esta API es de solo lectura. No crea dispositivos, no modifica estados y no envía comandos físicos mediante MQTT.

## 2. Autenticación y autorización

Todos los endpoints de consulta requieren una sesión autenticada.

La autenticación se realiza mediante la cookie de sesión administrada por el backend:

- Desarrollo: `homelab_session`.
- Producción: `__Host-homelab_session`.

La cookie de sesión es `HttpOnly`. El frontend debe realizar las solicitudes incluyendo las credenciales.

Cada consulta de recursos pertenecientes a un hogar requiere el permiso `VIEW_HOME`.

Los roles actualmente habilitados para consultar un hogar son:

- `OWNER`
- `ADMIN`
- `MEMBER`
- `VIEWER`

La autorización se realiza en el backend mediante la membresía activa del usuario. No es suficiente con proporcionar un identificador de hogar válido.

Los hogares eliminados y las membresías suspendidas no permiten acceder a los recursos.

Las solicitudes GET no requieren encabezado CSRF. La protección CSRF se aplica a las operaciones que modifican el estado.

Las respuestas de consulta incluyen:

`Cache-Control: private, no-store`

## 3. Resumen de endpoints

| Método | Endpoint | Descripción |
|---|---|---|
| GET | `/api/homes` | Lista los hogares del usuario autenticado |
| GET | `/api/homes/:homeId/spaces` | Lista los espacios activos de un hogar |
| GET | `/api/homes/:homeId/devices` | Lista los dispositivos y sus capacidades |
| GET | `/api/homes/:homeId/measurements` | Consulta las mediciones de un hogar |

Todos los identificadores `homeId` deben ser UUID válidos.

## 4. Listado de hogares

### GET `/api/homes`

Devuelve los hogares donde el usuario tiene una membresía activa.

Ejemplo de respuesta:

```json
{
  "homes": [
    {
      "homeId": "00000000-0000-4000-8000-000000000001",
      "name": "Mi hogar",
      "timezone": "America/Argentina/Cordoba",
      "role": "OWNER"
    }
  ]
}
```

Los hogares eliminados y las membresías que no estén activas se excluyen del resultado.

## 5. Consulta de espacios

### GET `/api/homes/:homeId/spaces`

Devuelve los espacios activos de un hogar autorizado.

Ejemplo de respuesta:

```json
{
  "spaces": [
    {
      "id": "00000000-0000-4000-8000-000000000010",
      "homeId": "00000000-0000-4000-8000-000000000001",
      "name": "Living",
      "description": "Ambiente principal"
    },
    {
      "id": "00000000-0000-4000-8000-000000000011",
      "homeId": "00000000-0000-4000-8000-000000000001",
      "name": "Cocina",
      "description": null
    }
  ]
}
```

Los espacios se ordenan por nombre.

Los espacios eliminados lógicamente no se incluyen.

## 6. Consulta de dispositivos

### GET `/api/homes/:homeId/devices`

Devuelve los dispositivos activos registrados en el hogar, junto con sus capacidades habilitadas y el estado reportado y deseado disponible.

Ejemplo de respuesta:

```json
{
  "devices": [
    {
      "id": "00000000-0000-4000-8000-000000000020",
      "homeId": "00000000-0000-4000-8000-000000000001",
      "spaceId": "00000000-0000-4000-8000-000000000010",
      "spaceName": "Living",
      "deviceKey": "SENSOR-LIVING-01",
      "name": "Sensor ambiental",
      "manufacturer": "HomeLab",
      "model": "Environmental Sensor",
      "firmwareVersion": "1.0.0",
      "protocolVersion": "1",
      "status": "ONLINE",
      "lastSeenAt": "2026-12-05T16:00:00.000Z",
      "capabilities": [
        {
          "id": "00000000-0000-4000-8000-000000000030",
          "code": "TEMPERATURE",
          "name": "Temperatura ambiente",
          "dataType": "NUMBER",
          "unit": "°C",
          "isControllable": false,
          "instanceKey": "default",
          "config": {},
          "state": {
            "desiredValue": 24,
            "reportedValue": 21.75,
            "reportedAt": "2026-12-05T16:00:00.000Z",
            "updatedAt": "2026-12-05T16:00:00.000Z"
          }
        },
        {
          "id": "00000000-0000-4000-8000-000000000031",
          "code": "HUMIDITY",
          "name": "Humedad relativa",
          "dataType": "NUMBER",
          "unit": "%",
          "isControllable": false,
          "instanceKey": "default",
          "config": {},
          "state": null
        }
      ]
    }
  ]
}
```

### Estados de conectividad

El campo `status` admite:

- `ONLINE`
- `OFFLINE`
- `UNAVAILABLE`

`lastSeenAt` puede ser `null` cuando el dispositivo todavía no registró una conexión.

### Ubicación

Los campos `spaceId` y `spaceName` pueden ser `null` cuando el dispositivo no tiene un espacio activo asociado.

La API no devuelve como ubicación activa un espacio eliminado lógicamente.

### Capacidades

Cada capacidad incluye:

| Campo | Descripción |
|---|---|
| `id` | Identificador de la capacidad del dispositivo |
| `code` | Código del catálogo de capacidades |
| `name` | Nombre descriptivo |
| `dataType` | Tipo de dato |
| `unit` | Unidad de medida, si corresponde |
| `isControllable` | Indica si la capacidad admite control |
| `instanceKey` | Identificador de instancia |
| `config` | Configuración de la capacidad |
| `state` | Estado deseado y reportado, o `null` |

Los tipos de datos disponibles son:

- `NUMBER`
- `BOOLEAN`
- `STRING`
- `JSON`

El campo `state` puede ser `null` cuando todavía no existe un registro de estado para esa capacidad.

Las capacidades deshabilitadas y eliminadas lógicamente se excluyen.

Los valores de `desiredValue` y `reportedValue` conservan el tipo JSON almacenado en PostgreSQL.

## 7. Consulta de mediciones

### GET `/api/homes/:homeId/measurements`

Devuelve mediciones históricas del hogar, ordenadas por fecha de medición descendente. Ante fechas iguales, se utiliza el identificador de medición en orden descendente.

### Parámetros de consulta

| Parámetro | Tipo | Predeterminado | Restricciones |
|---|---|---|---|
| `limit` | Entero | `100` | Entre 1 y 500 |
| `from` | Fecha y hora | Sin límite inferior | Debe incluir zona horaria |
| `to` | Fecha y hora | Sin límite superior | Debe incluir zona horaria |

Los filtros `from` y `to` son inclusivos.

El valor de `from` no puede ser posterior al de `to`.

Ejemplo:

`GET /api/homes/:homeId/measurements?limit=50&from=2026-12-05T00:00:00.000Z&to=2026-12-05T23:59:59.999Z`

Ejemplo de respuesta:

```json
{
  "measurements": [
    {
      "id": "125",
      "homeId": "00000000-0000-4000-8000-000000000001",
      "deviceId": "00000000-0000-4000-8000-000000000020",
      "deviceName": "Sensor ambiental",
      "capabilityId": "00000000-0000-4000-8000-000000000030",
      "capabilityCode": "TEMPERATURE",
      "capabilityName": "Temperatura ambiente",
      "instanceKey": "default",
      "spaceIdAtMeasurement": "00000000-0000-4000-8000-000000000010",
      "value": 21.75,
      "unit": "°C",
      "measuredAt": "2026-12-05T16:00:00.000Z",
      "receivedAt": "2026-12-05T16:00:01.500Z",
      "source": "PHYSICAL",
      "quality": "VALID"
    }
  ],
  "pagination": {
    "limit": 50,
    "returned": 1
  }
}
```

### Tipos de valores

El campo `value` conserva el tipo de dato de la medición:

- `NUMBER`: valor numérico.
- `BOOLEAN`: valor booleano.
- `STRING`: texto.
- `JSON`: objeto o valor JSON.

Los valores numéricos se devuelven como números JSON.

### Origen

El campo `source` admite:

- `PHYSICAL`
- `SIMULATED`

### Calidad

El campo `quality` admite:

- `VALID`
- `SUSPECT`
- `INVALID`

Las mediciones conservan su calidad original. La API no elimina automáticamente los registros sospechosos o inválidos.

### Espacio histórico

`spaceIdAtMeasurement` representa el espacio asociado al dispositivo en el momento de registrar la medición.

Puede ser `null` cuando la medición no tenía un espacio asignado.

Este campo no debe reemplazarse por la ubicación actual del dispositivo, ya que ambas informaciones representan momentos diferentes.

### Paginación

La implementación actual utiliza un límite máximo de resultados y devuelve:

- `limit`: cantidad solicitada.
- `returned`: cantidad realmente devuelta.

Todavía no implementa paginación mediante cursor ni un total de registros.

## 8. Errores HTTP

| Código | Error | Situación |
|---|---|---|
| 200 | — | Consulta completada |
| 400 | `invalid_home_id` | Identificador de hogar inválido |
| 400 | `invalid_measurement_query` | Parámetros de consulta inválidos |
| 400 | `invalid_measurement_range` | Rango temporal invertido |
| 401 | `unauthenticated` | No existe una sesión válida |
| 403 | `insufficient_permissions` | Rol sin permiso para el recurso |
| 404 | `home_not_found` | Hogar inexistente o sin membresía activa |

Para los hogares a los que el usuario no pertenece, se devuelve `404` en lugar de revelar su existencia.

## 9. Ejemplos con curl

Los siguientes ejemplos utilizan el entorno de desarrollo y una cookie de sesión previamente obtenida mediante el endpoint de autenticación.

No deben utilizarse valores reales de sesión en documentación, repositorios ni registros públicos.

Consultar los hogares:

```bash
curl --fail-with-body \
  -H "Cookie: homelab_session=<TOKEN_DE_SESION>" \
  http://127.0.0.1:3000/api/homes
```

Consultar espacios:

```bash
curl --fail-with-body \
  -H "Cookie: homelab_session=<TOKEN_DE_SESION>" \
  "http://127.0.0.1:3000/api/homes/<HOME_ID>/spaces"
```

Consultar dispositivos:

```bash
curl --fail-with-body \
  -H "Cookie: homelab_session=<TOKEN_DE_SESION>" \
  "http://127.0.0.1:3000/api/homes/<HOME_ID>/devices"
```

Consultar las últimas mediciones:

```bash
curl --fail-with-body \
  -H "Cookie: homelab_session=<TOKEN_DE_SESION>" \
  "http://127.0.0.1:3000/api/homes/<HOME_ID>/measurements?limit=100"
```

Consultar mediciones dentro de un período:

```bash
curl --fail-with-body \
  -H "Cookie: homelab_session=<TOKEN_DE_SESION>" \
  "http://127.0.0.1:3000/api/homes/<HOME_ID>/measurements?from=2026-12-05T00:00:00.000Z&to=2026-12-05T23:59:59.999Z&limit=200"
```

## 10. Integración con el frontend

Durante el desarrollo, Vite reenvía las solicitudes del prefijo `/api` al backend local.

El frontend debe utilizar solicitudes con credenciales incluidas para permitir el envío de las cookies de sesión.

Ejemplo:

```typescript
const response = await fetch(
  `/api/homes/${homeId}/devices`,
  {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  },
);
```

La autorización siempre se comprueba en el backend. El frontend no debe utilizar identificadores de hogares ni datos almacenados localmente como sustituto de la autorización del servidor.

## 11. Estado de implementación

Implementado:

- Listado de hogares del usuario autenticado.
- Consulta de espacios activos.
- Consulta de dispositivos activos.
- Consulta de capacidades habilitadas.
- Consulta de estados deseados y reportados.
- Consulta de mediciones históricas.
- Filtros temporales y límite de resultados.
- Validación de parámetros.
- Autorización por membresía activa y permiso `VIEW_HOME`.
- Verificación HTTP de integración con PostgreSQL.

Pendiente:

- Integración completa de estas consultas en el frontend.
- Paginación mediante cursor.
- Filtros adicionales por dispositivo, capacidad, espacio y calidad.
- API de creación y administración de espacios y dispositivos.
- API de control y ciclo de vida de comandos.

La implementación actual es exclusivamente de lectura y no ejecuta acciones físicas sobre los dispositivos.
