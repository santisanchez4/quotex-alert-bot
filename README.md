# quotex-alert-bot

Bot en Node.js para buscar señales de opciones binarias en Quotex (forex no-OTC, expiraciones de 1 a 5 min).
Incluye alertas por Telegram, backtests y motores de *forward test* que corren dentro de la página demo de Quotex.

## Objetivo del dueño

Tengo un saldo real muy chico en Quotex (unos $5, por debajo del mínimo de retiro) y quiero hacerlo crecer.
La idea es usarlo para operar con una escalera de montos:

- $1 por operación hasta llegar a $20.
- Después $2, $3 a partir de $30, y así hasta $10 por operación al llegar a $100.

Antes de arriesgar el saldo real quiero una estrategia con ventaja demostrada en números: un backtest con validación
fuera de muestra y un forward test en demo.

## Estructura

| Archivo | Qué hace |
|---|---|
| `src/index.js` | Bot de alertas: baja velas de Twelve Data, evalúa la estrategia y manda la señal por Telegram (07–21 UTC). |
| `src/strategy.js` | Estrategia original: pullback a EMA20 con filtros RSI / ADX / ATR. |
| `src/data.js`, `src/telegram.js` | Descarga de velas (Twelve Data) y envío a Telegram. |
| `src/backtest.js`, `src/live-watch.js` | Backtest y monitor en vivo sobre datos de Twelve Data. |
| `src/quotex-hook.js` | Paso 1 dentro de la página de Quotex: captura el WebSocket de la página (`window.__qxSock`) y registra cortes. |
| `src/quotex-download.js` | Baja el historial de velas de 1m de Quotex (45 días) a IndexedDB. |
| `src/quotex-backtest.js` | Backtest de la estrategia EMA20 con los precios de Quotex. |
| `src/quotex-research.js`, `src/quotex-research2.js`, `src/quotex-sr-research.js` | Búsqueda de variantes (rachas, RSI, Bollinger, soportes/resistencias, divergencia triangular), con partición train/test cronológica. |
| `src/quotex-engine*.js` | Motores de forward test dentro de la página. Solo mandan órdenes si la URL contiene `demo-trade`. |

Para el bot de alertas: copiar `.env.example` a `.env`, completar las claves y ejecutar `npm install && npm start`.
Los scripts `quotex-*.js` se pegan en la consola de la página demo de Quotex, primero el hook y después el motor.

## Resultados hasta ahora

Break-even: con un pago del 80–88%, hace falta ganar entre el 53% y el 56% de las operaciones.

1. **EMA20 pullback** (6 semanas, 6 pares USD, precios de Quotex): 430 señales. Win rate de 53.3% a 1m, 51.9% a 2m,
   49.5% a 3m y 46.3% a 5m. No tiene ventaja. Con los datos de Twelve Data daba 68–79%, pero esa ventaja no se repite
   con el feed de precios de Quotex.
2. **Búsqueda de variantes** (56 configuraciones × 4 expiraciones; forex, OTC cripto y OTC de pago alto): ninguna
   supera el break-even fuera de muestra. La mejor por activo daba 58% en train y 47–50% en test.
3. **Soportes y resistencias**: 51.8% en train y 49.9% en test.
4. **Divergencia triangular** (z-score del cross contra su sintético armado con los pares USD; se apuesta a que converge):
   ~58–60% en el backtest de 45 días, en AUDCAD, AUDCHF, AUDJPY y CADJPY. En el forward test en demo dio **4W/10L (29%)**
   en señales válidas, con las entradas reales calzando con las de papel (1–3 s de retraso). Todavía no confirma ventaja.
5. **Monte Carlo de la escalera**: empezando con $5, pago del 85% y 58% de aciertos, se llega a $100 solo en ~51% de los casos.

Problemas técnicos que ya están resueltos (detalles en los comentarios del código):

- Quotex ignora `orders/open` si ese activo no está seleccionado en la conexión.
- Si la pestaña queda oculta, el WebSocket se corta.
- Después de que vence una orden, Quotex deja de mandar ticks de ese cross por ~1 min, lo que generaba señales falsas.

## Lo que pido revisar

- ¿Hay errores en los backtests (lookahead, sesgo de selección, cálculo del break-even)?
- ¿Por qué la divergencia triangular da ~58% en el backtest y 29% en demo?
- ¿Hay alguna estrategia con base estadística para expiraciones cortas en Quotex, o el pago (<100%) la hace inviable?
- ¿Cuál es una gestión de riesgo sensata para un saldo de ~$5?

## Revisión

Esa revisión está en [`docs/AUDIT.md`](docs/AUDIT.md). El resumen es: el punto de equilibrio está bien calculado, los backtests de una sola serie no miran el futuro, y ninguna regla publicada ni las dos reglas nuevas (reversión después de un movimiento extremo, y un efecto de hora del día) superan el punto de equilibrio en un examen que no se usó para elegirlas. El ~58% de la divergencia triangular es lo que se espera de quedarse con la mejor de muchas pruebas; en un año de velas de forex ajenas a Quotex la misma regla dio 52.4%. Con $5 y apuestas de $1, lo habitual es perder el saldo antes de llegar a $20.

Para repetir los números (no manda órdenes; baja velas públicas de Dukascopy, hace falta Python 3):

```bash
node src/evaluate.js --selftest
node src/evaluate.js --download
node src/evaluate.js --write
```

Los números de la corrida de esta revisión están en [`docs/eval-results.txt`](docs/eval-results.txt).
