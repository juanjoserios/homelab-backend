# HomeLab Backend

Servicio backend de la plataforma de domótica HomeLab.

HomeLab Backend proporciona los servicios de aplicación, la capa de
persistencia, la API HTTP y la integración MQTT necesarios para gestionar
hogares, dispositivos, capacidades, telemetría y acceso de usuarios.

El proyecto está diseñado para integrarse tanto con controladores físicos
como con dispositivos simulados. El backend administra la comunicación
y la persistencia de datos. El control del termostato en tiempo real y la
activación física de relés siguen siendo responsabilidad del controlador
embebido.

## Funcionalidades implementadas

- Autenticación de usuarios y administración de sesiones.
- Gestión de miembros de hogares y autorización basada en roles.
- Registro de dispositivos y administración de credenciales.
- Aprovisionamiento, revocación y reconciliación de credenciales.
- Persistencia en PostgreSQL mediante Drizzle ORM.
- Recepción de telemetría de dispositivos mediante MQTT QoS 1.
- Bridge MQTT CTRL-HL01 para recibir comandos y publicar resultados.
- Comunicación del bridge con el simulador nativo C mediante JSONL.
- Restauración del acumulado energético desde PostgreSQL.
- Protocolos de payload de telemetría v1 y v2.
- Procesamiento idempotente de telemetría para el protocolo v2.
- Métricas de conectividad y telemetría de dispositivos.
- Endpoints de salud y disponibilidad del servicio.
- Scripts de verificación operativa.

La distribución MQTT de comandos hacia el simulador nativo CTRL-HL01
y la publicación de sus resultados están implementadas y verificadas.

La API HTTP para solicitar comandos y su integración con el ciclo de vida
persistente de `commands` y `command_events` todavía están pendientes.

La estructura exacta de los mensajes MQTT, la jerarquía de topics y el
estado de implementación se encuentran documentados en
[docs/mqtt-contract.md](docs/mqtt-contract.md).

## Tecnologías utilizadas

| Componente | Tecnología |
|---|---|
| Runtime | Node.js |
| Lenguaje | TypeScript |
| Framework HTTP | Fastify |
| Base de datos | PostgreSQL |
| Acceso a datos | Drizzle ORM |
| Cliente MQTT | MQTT.js |
| Broker MQTT | Eclipse Mosquitto |
| Validación | Zod |
| Hash de contraseñas | Argon2id |
| Configuración | dotenv |
| Ejecución en desarrollo | tsx |

## Requisitos

Las versiones indicadas reflejan el entorno de desarrollo utilizado
para este proyecto. Las versiones mínimas admitidas también están
declaradas en `package.json`.

- Node.js >= 26.13.1
- npm >= 11.20.0
- PostgreSQL
- Un broker MQTT compatible con MQTT 3.1.1
- Credenciales MQTT para las identidades del backend y del provisionador

Docker puede utilizarse para ejecutar PostgreSQL y Mosquitto, aunque
la aplicación no depende de una configuración específica de contenedores.

## Estructura del proyecto

    src/
    ├── application/       # Servicios de aplicación, casos de uso y puertos
    ├── config/            # Configuración y validación del entorno
    ├── database/
    │   ├── migrations/    # Migraciones SQL y metadatos de Drizzle
    │   ├── schema/        # Definiciones del esquema de base de datos
    │   └── seeds/         # Datos iniciales de referencia
    ├── infrastructure/
    │   ├── crypto/        # Infraestructura criptográfica
    │   ├── database/      # Repositorios y adaptadores PostgreSQL
    │   ├── messaging/     # Consumidor MQTT de telemetría
    │   └── scheduling/    # Tareas programadas
    ├── messaging/
    │   └── mqtt/          # Esquemas, topics y conexiones MQTT
    ├── modules/           # Módulos funcionales
    ├── presentation/
    │   └── http/          # Rutas y capa de presentación HTTP
    ├── scripts/           # Scripts de verificación y operación
    └── server.ts          # Punto de composición de la aplicación

    docs/
    └── mqtt-contract.md   # Contrato del protocolo MQTT

## Instalación

Clonar el repositorio e instalar las dependencias:

    npm install

Crear el archivo de configuración local:

    cp .env.example .env
    chmod 600 .env

Editar `.env` y configurar la conexión a la base de datos, el broker MQTT
y el origen del frontend.

No publicar `.env` ni archivos que contengan credenciales.

### Archivos de contraseñas

Las contraseñas de PostgreSQL y MQTT se leen desde archivos externos,
cuyas rutas se indican mediante las siguientes variables de entorno:

- `DATABASE_PASSWORD_FILE`
- `MQTT_BACKEND_PASSWORD_FILE`
- `MQTT_PROVISIONER_PASSWORD_FILE`

Cada archivo debe contener la contraseña correspondiente en texto.
Los archivos deben mantenerse fuera del repositorio y contar con
permisos de acceso restringidos.

Como medida de seguridad, un archivo de contraseñas perteneciente al
usuario que ejecuta la aplicación normalmente debería tener permisos `600`.

Los archivos de contraseñas MQTT deben coincidir con las credenciales
configuradas en el broker. Las identidades del backend y del provisionador
son independientes.

## Configuración del entorno

El archivo `.env.example` documenta las variables de configuración
disponibles.

| Variable | Propósito |
|---|---|
| NODE_ENV | Entorno de ejecución |
| HOST | Dirección de escucha HTTP |
| PORT | Puerto HTTP |
| FRONTEND_ORIGIN | Origen frontend permitido |
| DATABASE_HOST | Dirección del servidor PostgreSQL |
| DATABASE_PORT | Puerto PostgreSQL |
| DATABASE_NAME | Nombre de la base de datos |
| DATABASE_USER | Usuario de PostgreSQL |
| DATABASE_PASSWORD_FILE | Ruta al archivo de contraseña PostgreSQL |
| DATABASE_SSL | Habilitar SSL para PostgreSQL |
| MQTT_HOST | Dirección del broker MQTT |
| MQTT_PORT | Puerto MQTT |
| MQTT_BACKEND_USERNAME | Usuario MQTT del backend |
| MQTT_BACKEND_CLIENT_ID | Identificador del cliente MQTT del backend |
| MQTT_BACKEND_PASSWORD_FILE | Archivo de contraseña MQTT del backend |
| MQTT_PROVISIONER_USERNAME | Usuario MQTT del provisionador |
| MQTT_PROVISIONER_CLIENT_ID | Identificador del cliente MQTT del provisionador |
| MQTT_PROVISIONER_PASSWORD_FILE | Archivo de contraseña MQTT del provisionador |
| MQTT_CONNECT_TIMEOUT_MS | Tiempo máximo de espera para conectar a MQTT |
| MQTT_RECONNECT_PERIOD_MS | Intervalo de reconexión MQTT |
| RECONCILIATION_ENABLED | Habilitar reconciliación de credenciales |
| RECONCILIATION_INTERVAL_MS | Intervalo de ejecución de la reconciliación |
| RECONCILIATION_STALE_AFTER_MS | Umbral para considerar una credencial obsoleta |
| RECONCILIATION_BATCH_SIZE | Cantidad máxima de registros por lote |

La aplicación valida la configuración durante el inicio.

## Configuración de la base de datos

Verificar que PostgreSQL esté funcionando y que existan la base de datos
y el usuario configurados.

Aplicar las migraciones:

    npm run db:migrate

Los archivos de migración se encuentran en:

    src/database/migrations/

Actualmente, el proyecto contiene las migraciones `0000` a `0008`.

El catálogo inicial de capacidades puede cargarse mediante:

    npm run db:seed

Ejecutar la carga inicial cuando se prepare una base de datos nueva que
necesite los datos de referencia de capacidades.

Los comandos de migración y carga inicial utilizan la configuración
de conexión definida en `.env`.

## Ejecución de la aplicación

Iniciar el servidor en modo desarrollo:

    npm run dev

Generar la compilación:

    npm run build

Ejecutar la aplicación compilada:

    npm start

Verificar los tipos de TypeScript sin generar archivos de compilación:

    npm run typecheck

Los archivos compilados se generan en el directorio `dist/`.

## Endpoints de salud

El servidor HTTP expone los siguientes endpoints:

| Endpoint | Propósito |
|---|---|
| GET /health/live | Verificar que el proceso esté activo |
| GET /health/ready | Verificar que la aplicación esté preparada |

El endpoint de disponibilidad permite determinar si la aplicación está
en condiciones de atender solicitudes, y no solamente si el proceso
se encuentra en ejecución.


## API HTTP de consulta

La API permite consultar los hogares autorizados, sus espacios,
dispositivos, capacidades y mediciones históricas.

Los endpoints de consulta requieren una sesión autenticada y el permiso
`VIEW_HOME` sobre el hogar solicitado.

La implementación incluye:

- `GET /api/homes`
- `GET /api/homes/:homeId/spaces`
- `GET /api/homes/:homeId/devices`
- `GET /api/homes/:homeId/measurements`

Los recursos se consultan desde PostgreSQL. Las mediciones admiten
filtros temporales y un límite configurable de resultados.

Consultar [docs/http-read-api.md](docs/http-read-api.md) para conocer
los contratos completos, parámetros, respuestas, reglas de autorización
y ejemplos de uso.

## Pruebas y verificaciones

El comando de pruebas predeterminado ejecuta la suite local de verificación:

    npm test

Actualmente incluye:

- Verificación del servicio de autenticación.
- Verificación HTTP de autenticación.
- Verificación de autorización de hogares.
- Verificación del contrato y los esquemas MQTT.

Ejecutar las verificaciones estáticas y la compilación de producción:

    npm run typecheck
    npm run build

### Verificaciones de integración con PostgreSQL y MQTT

Existen scripts adicionales para verificar la ingesta de telemetría:

    DATABASE_NAME=homelab_migration_test npm run telemetry:verify-ingestion

    DATABASE_NAME=homelab_migration_test npm run telemetry:verify-mqtt

Verificar los endpoints HTTP de consulta de hogares, espacios,
dispositivos, capacidades y mediciones:

    DATABASE_NAME=homelab_migration_test npm run home:verify-read-http

Estas pruebas requieren que exista una base de datos exclusiva para
pruebas y que tenga aplicadas las migraciones correspondientes.

La prueba de integración MQTT también requiere que el broker y su
configuración de prueba estén disponibles.

Utilizar siempre una base de datos de pruebas para las verificaciones
de integración. Nunca ejecutar estas pruebas contra la base de datos
principal de la aplicación.

Los scripts de verificación incluyen controles de seguridad para
evitar seleccionar accidentalmente una base de datos no autorizada.

Existen otros scripts especializados de verificación disponibles
en `package.json`. Algunos requieren un broker MQTT activo, acceso
a la base de datos o infraestructura operativa.

Revisar el script correspondiente antes de ejecutarlo.

La suite predeterminada de `npm test` no reemplaza las pruebas de
integración con PostgreSQL y el broker MQTT.

## Integración MQTT

El backend utiliza MQTT 3.1.1.

La recepción de telemetría utiliza:

    homelab/v1/devices/+/telemetry

El bridge CTRL-HL01 utiliza:

    homelab/v1/devices/{deviceId}/commands
    homelab/v1/devices/{deviceId}/command-results

El bridge se ejecuta como un proceso independiente:

    npm run device:run-ctrl-hl01

En el entorno aislado de pruebas:

    DATABASE_NAME=homelab_test NODE_ENV=test npm run device:run-ctrl-hl01

El proceso recupera el acumulado energético desde la base seleccionada,
inicia el simulador C y habilita la recepción de comandos después de
confirmar la restauración.

Por defecto utiliza el simulador nativo Linux CTRL-HL01. Para pruebas
controladas puede seleccionarse otro ejecutable mediante
`CTRL_HL01_SIMULATOR_PATH`.

Los comandos soportados son:

- `SET_TARGET_TEMPERATURE`.
- `SET_THERMOSTAT_MODE`.
- `SET_RELAY`.

Los comandos se transportan al núcleo C mediante JSONL. Los resultados
`ACKNOWLEDGED` y `FAILED` se publican mediante MQTT QoS 1.

La API HTTP para solicitar comandos y la persistencia del ciclo de vida
de sus resultados continúan pendientes.

Documentación:

- [Contrato MQTT](docs/mqtt-contract.md).
- [Arquitectura y operación del bridge CTRL-HL01](docs/ctrl-hl01-mqtt-bridge.md).

### Seguridad del transporte MQTT

El módulo actual de conexiones MQTT utiliza el protocolo `mqtt` y
no configura TLS.

No exponer esta configuración de conexión en redes no confiables
sin incorporar un transporte autenticado y cifrado.

## Consideraciones de seguridad

- Las contraseñas se cargan desde archivos externos.
- Las contraseñas no deben almacenarse en el repositorio.
- Las contraseñas de usuarios se procesan mediante Argon2id.
- La autenticación utiliza sesiones administradas por el servidor.
- La autenticación HTTP incorpora protecciones mediante cookies y CSRF.
- La configuración CORS HTTP está restringida al origen frontend definido.
- La autorización se aplica mediante membresías y roles de los hogares.
- Las identidades MQTT del backend y del provisionador están separadas.
- El despliegue de producción debe utilizar transporte cifrado para las
  conexiones de red y credenciales correctamente restringidas.

Nunca publicar `.env`, contraseñas de PostgreSQL, contraseñas MQTT,
claves privadas ni ningún otro material secreto.

## Límites de la implementación actual

La integración de comandos MQTT está implementada en el bridge CTRL-HL01,
pero todavía no dispone de una API HTTP de negocio ni de integración
persistente del ciclo de vida de comandos.

Continúan pendientes:

- API HTTP autenticada y autorizada para solicitar comandos.
- Coordinación de estados de `commands` con los resultados MQTT.
- Persistencia transaccional de eventos en `command_events`.
- Reconciliación de comandos pendientes después de reinicios.
- Mensajes de disponibilidad y Last Will and Testament.
- Canal independiente de estado reportado.
- Identificadores de arranque (`bootId`) y secuencias de telemetría.

Thermostat Core continúa siendo responsable de:

- Validación de sensores.
- Modos de funcionamiento AUTO y MANUAL.
- Control mediante histéresis.
- Estado seguro de las salidas.
- Detección y reporte de fallas.
- Decisiones finales de activación de relés físicos.

Las pruebas de esta etapa utilizan el simulador nativo Linux. No constituyen
una validación del hardware STM32, del gateway ESP32 ni de relés físicos.

Consultar [docs/mqtt-contract.md](docs/mqtt-contract.md) y
[docs/ctrl-hl01-mqtt-bridge.md](docs/ctrl-hl01-mqtt-bridge.md) para conocer
el alcance y las limitaciones vigentes.
