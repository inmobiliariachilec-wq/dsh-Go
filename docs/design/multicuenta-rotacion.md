# Multicuenta y rotación (DSH Go 2.3.3)

Rama: `feat/multicuenta-rotacion`.

Meta: usar varias cuentas del mismo proveedor y repartir el trabajo entre
ellas cuando una falla, se queda sin cuota o recibe un límite de tasa.

## Punto de partida (2.3.3)

- **Canales de modelos:** cada canal guarda una dirección y una clave. El motor
  acepta hasta **8 canales de respaldo** (`fallbackIds` en
  `runtime/agent-host/lib/agents/channels.js`).
- **Pasarela local:** prueba el canal actual y sus respaldos en orden. Si uno
  falla antes de enviar la primera respuesta (401/403/408/429/5xx, cuota o
  saldo agotado, límite de tasa, modelo no disponible, tiempo de espera), pasa
  al siguiente y deja al que falló en espera (15 s base, con aumento
  exponencial, hasta 5 min). Si todos están en espera, prueba el que falló
  hace más tiempo.
- **Límite anterior:** la pasarela solo intentaba **3 candidatos**
  (`MAX_FAILOVER_ATTEMPTS = 3`) y la interfaz solo dejaba elegir **2 respaldos**
  (`_fallbackLimit = 2`). Los respaldos 3 a 8 nunca se usaban.
- **Cuentas con inicio de sesión (ChatGPT oficial, ChatGPT Codex, Claude):** una
  sola cuenta por proveedor a la vez. Cambiar de cuenta exige cerrar la sesión
  actual.

## Fase 1 (esta rama): componentes de multicuenta

La lógica de multicuenta vive en componentes con pruebas propias. No hay
constantes ni reglas sueltas dentro de la pasarela.

| Componente | Archivo | Responsabilidad |
|---|---|---|
| `AccountPool` | `runtime/agent-host/lib/agents/account-pool.js` | Orden de candidatos, límite de intentos (`MAX_POOL_SIZE = 9`), espera por cuenta, recuperación, reinicio por backend y salud por cuenta. Sin HTTP ni estado del servidor. |
| Pasarela | `runtime/agent-host/lib/agents/gateway.js` | Consume `AccountPool`: `begin`, `recordFailure`, `recordSuccess`, `clearAll`, `clearMatching`. Ya no guarda el mapa de esperas ni calcula duraciones. |
| Canales | `runtime/agent-host/lib/agents/channels.js` | Valida `fallbackIds` con `MAX_FALLBACKS` del componente: una sola fuente de verdad. |
| Interfaz | `app/lib/ui/remote/channels/channel_pool_limits.dart` | Espejo de los límites en la app (`channelMaxFallbacks = 8`, `channelMaxPoolSize = 9`). El formulario avanzado lo usa en lugar de un número fijo. |

API de `AccountPool`:

- `begin(backendKey, candidates)` → lista ordenada `[{ cand, key }]`: cuentas
  listas en el orden configurado (máximo `maxAttempts = 9`). Si todas están en
  espera, devuelve una sola sonda: la que falló hace más tiempo.
- `recordFailure(key, { status, retryAfterHeader })` → marca la cuenta en
  espera. 401/403: 3 min fijos. 400 (cuota o tasa): 60 s, que se duplican hasta
  5 min. Otros: `retry-after` si existe; si no, 15 s que se duplican hasta
  5 min.
- `recordSuccess(key)` → la cuenta vuelve a estar lista y su contador de fallos
  vuelve a cero.
- `clearMatching(prefixes)` / `clearAll()` → limpia las esperas de un backend
  (por id o slug) o de todos.
- `health(backendKey, candidates)` → estado por cuenta (`ready` o `cooling`,
  fallos, motivo y espera restante). Es la base para la fase 3 en la interfaz.
- `isRetryableFailure(status, bodyText)` y `parseRetryAfterMs(...)` → reglas de
  "pasar a la siguiente cuenta" y lectura del encabezado `retry-after`.

Pruebas:

- `runtime/tests/account-pool.test.mjs`: prueba el componente sin red, con reloj
  falso (límites, orden, esperas, sonda, limpieza, salud, clasificación de
  errores).
- `runtime/tests/multi-account-rotation.test.mjs`: prueba la pasarela completa
  con 9 cuentas encadenadas.

Comportamiento de la rotación:

- Se intenta siempre en el orden configurado, saltando las cuentas en espera.
- Un error 429, de cuota o 5xx pone la cuenta en espera y la siguiente toma el
  turno.
- No se reparte carga entre cuentas sanas (no es turno rotativo). Así el
  historial de una conversación no cambia de canal sin motivo.
- La cuenta principal vuelve a usarse cuando termina su espera o cuando cambia
  la ruta del agente.

## Fase 2: varias cuentas con inicio de sesión (ChatGPT / Claude)

Pendiente. Requiere cambios en el puente de autenticación del motor:

- `app/assets/engine/auth/bridge.mjs`: hoy guarda un registro por proveedor
  (`llm-pi-ai/<id>`). Pasar a una lista ordenada de cuentas por proveedor, con
  una marcada como activa.
- `app/assets/engine/auth/siwc/store.mjs` y `oauth.mjs`: guardar varios
  permisos (uno por cuenta) y agregar "Añadir cuenta" sin cerrar las demás.
- `runtime/agent-host/lib/agents/gateway.js`: añadir candidatos de cuenta al
  final de la cadena cuando el agente use una suscripción. Los errores de cuota
  o límite de tasa ya se reconocen (`RATE_LIMIT`, `subscription_sharing_usage_limit_exceeded`).
  La cadena de cuentas puede reutilizar `AccountPool` tal cual.
- Interfaz (`subscriptions_state.dart`, `subscription_page.dart`,
  `providers_page.dart`): lista de cuentas por proveedor, cuenta activa,
  reordenar, eliminar y ver cuota.
- Seguridad: los permisos siguen en el almacén de credenciales del motor, nunca
  en registros ni en la nube.

## Fase 3: salud y cupo por cuenta

- Mostrar en **Canales de modelos** la última vez que cada cuenta respondió, el
  motivo del último error y la espera restante (usar `AccountPool.health`).
- Aviso cuando todas las cuentas de una cadena estén en espera.
- Botón para probar todas las cuentas en orden.

## Relación con BIA Super Bicho 2.3.3

Los instaladores de `BIA_2.3.3` en Google Drive son APK y EXE, sin código
fuente. La base de código 2.3.3 es este repositorio (`dsh-Go`, versión
2.3.3+1). El repositorio privado `dsh-go-es-super-bicho` contiene la versión
anterior (código 2.0.0+1) con los cambios de Super Bicho y español. Para BIA
2.3.3 con multicuenta hay que elegir una de dos rutas:

1. Portar los cambios de Super Bicho y español desde `dsh-go-es-super-bicho`
   a esta rama sobre 2.3.3.
2. Subir a GitHub el código fuente exacto que generó los instaladores
   `BIA_2.3.3` y aplicar aquí la multicuenta.
