# Auditoría de los backtests de Quotex

Revisión del código en este repositorio. No se agregó ninguna orden real ni de demo: `src/evaluate.js` solo lee velas y hace cuentas. Los números nuevos salen de velas de 1 minuto BID de Dukascopy (15 dic 2025 – 14 dic 2026, días de semana), no del feed de Quotex. El archivo de velas de Quotex no está en el repo y no se puede bajar sin la sesión del bróker.

La corrida completa está en [`eval-results.txt`](eval-results.txt).

## Resumen para el dueño

El punto de equilibrio está bien calculado. Con un pago del 80% hay que acertar el **55.6%** de las operaciones. Con 88%, el **53.2%**. La fórmula es `1 / (1 + pago)`.

Los backtests de una sola serie (EMA, rachas, RSI, Bollinger) no miran el futuro: la señal usa la vela ya cerrada y la entrada es la apertura de la vela siguiente. El problema no es ese. El problema es que se probaron cientos de reglas, pares y plazos, y se publicó la que salió mejor. Si todas fueran una moneda, la "mejor" de 64 reglas con 200 operaciones sale en promedio en **58%**. El 58–60% de la divergencia triangular es justo ese número.

Esa regla, copiada tal cual está en el motor (`K=3`, ventana de 30 minutos, expiración de 2 minutos, los cuatro pares AUD/CAD/JPY), en un año de velas de forex que no son de Quotex acertó el **52.4%** (4274 ganadas de 8162 decididas; intervalo 51.3–53.4%). Eso pierde dinero con pago del 80% y también con 88%. El último trimestre, que no se usó para elegir nada, dio 54.6%: sigue perdiendo con 80% y no alcanza para declararlo ganador con 88% (p = 0.10).

Las 4 ganadas y 10 perdidas del forward test en demo (**28.6%**, intervalo 12–55%) casi no pueden salir de un 58% real: la probabilidad de 4 o menos aciertos, si de verdad fuera 58%, es **2.5%**. Sí pueden salir de una moneda (9%) o del 52% que dio el año independiente (6%). O sea: el 58% no se sostiene, y 14 operaciones no alcanzan para probar que la regla es peor que el azar. Alcanzan para no apostarle.

Se probaron además dos reglas elegidas antes de mirar estos datos, con el último trimestre guardado como examen:

- Volver atrás después de un movimiento de 1 minuto extremo (`|z| ≥ 2.5` contra la hora previa). En el examen: **49.9%** (3943 / 7896; intervalo 48.8–51.0%). Pierde unos 10 centavos por dólar apostado con pago del 80%. En el año entero, juntando los tres bloques, da **52.0%** (intervalo 51.5–52.6%). Hay una reversión chica y real frente a una moneda, y no alcanza para el pago.
- Una sola hora del día, la mejor de la primera mitad del año: USDJPY a las 18 UTC, comprando, 54.2% en 1480 operaciones. En el trimestre siguiente dio 51.0% (p = 0.30 contra una moneda). El examen final de esa regla no se abrió.

Con **$5** y apuestas fijas de **$1**, la chance de llegar a $20 antes de no poder apostar más es baja salvo que el acierto sea claramente mayor al punto de equilibrio, y ese acierto no está. Con 50% de aciertos y pago del 80%, llegar a $20 pasa el **1.5%** de las veces y llegar a $50 es prácticamente nunca. Incluso un 58% real —que estos datos no muestran— con pago del 80% llega a $20 solo el **44%** de las veces. Lo más probable es perder los $5.

No conviene operar el saldo real con ninguna regla de este repo.

## 1. Punto de equilibrio, empates, pago y spread

La fórmula publicada es la correcta. En `src/backtest.js` línea 135 se imprime `100 / (1 + PAYOUT)` con `PAYOUT` en fracción (0.85 → 54.05%). En `src/quotex-research.js` líneas 89–90 y en `src/quotex-research2.js` líneas 85–86 y 96, `1 / (1 + pago)`. El rango del README (53–56% para pagos de 88–80%) coincide: `1/1.88 = 53.19%`, `1/1.80 = 55.56%`.

Un empate con devolución de la apuesta no cambia ese umbral. El valor esperado por operación decidida es positivo solo si `ganadas / (ganadas + perdidas) > 1/(1+pago)`. Los scripts hacen eso: el empate no entra en el porcentaje (`src/backtest.js` líneas 116–122; `src/quotex-research.js` línea 74; `src/quotex-research2.js` línea 74; `src/quotex-sr-research.js` línea 123). Si Quotex devolviera el empate como pérdida, el umbral sería más alto. En forex de 5 dígitos el empate exacto es raro en el feed del bróker; en las velas de Dukascopy de esta revisión los empates son cerca del 4% de las señales de 1 minuto (minutos en que el bid no se movió) y se trataron como devolución.

Lo que los backtests no hacen:

- El pago es un número fijo. `src/backtest.js` línea 16 usa 85% para todos los pares y todas las horas. `src/quotex-research2.js` línea 89 cae en 80% si no se pasa una tabla. El motor en vivo sí ve el pago del momento (`src/quotex-engine-tri.js` línea 16 exige `minPayout: 83`, y línea 122 guarda `percentProfit`). Una regla puede "ganar" el 54% en horas en que el bróker paga 70%, y el backtest no lo ve.
- No hay spread ni retraso en el fill de las velas. La opción binaria cobra el margen en el pago, así que no hace falta restar un spread aparte si la liquidación es el mismo precio del bróker. Sí hace falta no suponer que se entra en la apertura exacta. El bot de Telegram pregunta cada 90 segundos (`src/index.js` línea 141) y acepta señales de hasta 90 segundos (`src/strategy.js` líneas 56–58). `src/backtest.js` líneas 89–97 mide una entrada tardía, pero el número que se recuerda es el de la entrada instantánea. En el motor de la página la orden sale unos 0.25 s después del minuto más 400 ms de `instruments/update` (`src/quotex-engine-tri.js` líneas 110–113 y 163).

## 2. Lookahead y alineación de la entrada

### Una sola serie: la entrada está bien hecha

`src/strategy.js` líneas 129–133 y 160–179 usan la vela cerrada (`len-2`) y dejan afuera la vela en formación. Los indicadores de `technicalindicators` están alineados al final del array: cambiar solo el último cierre mueve el último RSI/EMA/ATR/ADX y no mueve el valor en `length-2`. Eso se comprobó en esta revisión. `src/backtest.js` líneas 75–88 arma la ventana hasta la vela `i+1` (como el bot en vivo) y `analyze()` lee `len-2`, que es la vela `i`. La entrada es `c1[i+1].open` y la salida de una expiración de N minutos es el cierre de `c1[i+N]`, o sea N minutos después de esa apertura. No es lookahead.

`src/quotex-backtest.js` líneas 5–6 y 71–88 hacen lo mismo con las velas de Quotex: la señal es la vela `i` ya cerrada, la entrada es la apertura del minuto siguiente (`curMin = T+60`), y la salida de N minutos es el cierre de la vela que abre en `curMin + 60*(N-1)`. El reloj de la vela se trata como hora de apertura en todo el repo (también al armar velas de 5 minutos, líneas 64–68). Si la API marcara la hora de cierre, toda expiración quedaría corrida un minuto. El código es consistente con hora de apertura; no hay forma de demostrarlo sin el JSON del bróker.

La tendencia de 5 minutos en ese backtest solo entra cuando la vela de 5 minutos ya cerró (`c5[k].time + 300 <= curMin`, líneas 74–75). En vivo, `src/index.js` líneas 71–72 le pasa a `getTrend()` las 500 velas de Twelve Data, y la última es la vela de 5 minutos que todavía se está formando (`src/data.js` líneas 12–14, `src/strategy.js` líneas 97–103). Eso cambia señales entre el bot de alertas y el backtest. No infla el backtest: el backtest es el más limpio de los dos.

El 68–79% con Twelve Data no está en un log con tamaño de muestra. No se puede ponerle intervalo. No se repitió con los precios de Quotex (430 señales, ver abajo). La diferencia de librería de indicadores no explica un salto de 20 puntos.

Soportes y resistencias: un swing solo se opera después de confirmado (`src/quotex-sr-research.js` líneas 27–28, `known = bars[j+k].last`, y se agrega al libro en el índice siguiente, líneas 57–58). Esa parte no mira el futuro.

Detalle menor: si a la entrada tardía de `src/backtest.js` le falta la vela de salida, la marca como empate (línea 93) y desaparece del porcentaje. Son las últimas velas de la muestra.

### Divergencia triangular: la señal no es un precio que se pueda comprar

En `src/quotex-research2.js` líneas 17 y 35, `d` en el minuto `t` es el log del cierre del cruce menos el sintético armado con los cierres de las dos patas en dólares **en el mismo timestamp de vela**. La fórmula del sintético es la correcta (AUDCAD = AUDUSD × USDCAD, EURJPY = EURUSD × USDJPY, CADJPY = USDJPY / USDCAD). El z-score usa la media y el desvío de los `w` minutos anteriores, sin el minuto actual (líneas 38–44). La entrada es la apertura del minuto siguiente y la salida es el cierre N minutos después (línea 74). En una serie sola, eso sería causal.

El cierre de cada vela es el último tick de ese minuto, y esos tres últimos ticks no tienen por qué ser el mismo segundo. Una pata puede estar hasta ~60 segundos atrasada respecto de otra. Esa diferencia no existió como un precio único. En el minuto siguiente las tres patas se actualizan y la diferencia "vuelve". El backtest cobra esa vuelta. No es lookahead de una vela futura: es comparar tres fotos que no fueron simultáneas.

El motor en vivo intenta frenar el caso grosero: si alguna pata no tuvo tick en los últimos 8 segundos, no opera (`src/quotex-engine-tri.js` líneas 148–157, `maxStale: 8`). El backtest de velas no tiene la hora del último tick, así que no puede aplicar ese filtro. Además, si el desvío de `d` es casi cero (precio congelado), el piso `1e-18` (línea 43, y en el motor línea 90) convierte un tick de un pip en un `|z|` enorme. El comentario del motor (líneas 148–149) dice que Quotex deja de mandar ticks del cruce cerca de un minuto después de que vence una orden, y eso fabricaba `|z|` de 6 a 20. Esas señales falsas están en la familia que el backtest de velas no sabe eliminar.

## 3. Sesgo de selección

Los scripts de búsqueda sí parten la historia en train y test. Eso está bien como intención y no alcanza, por cuatro motivos.

**Se publicaron los ganadores.** `src/quotex-research.js` `configs()` arma 64 reglas (rachas 10, RSI 40, Bollinger 6, velas grandes 6, pullback 2) por 4 expiraciones = 256 pruebas. El "56 × 4" del README es el subconjunto sin velas grandes ni pullback (10+40+6). `src/quotex-research2.js` suma 16 reglas triangulares × 4 plazos y, en `QRS2`, 62 reglas de velas × 4. `src/quotex-sr-research.js` suma unas 59 reglas de niveles × 4 (swings 48, números redondos 4, día previo 3, doble techo/suelo 4). `top()` ordena por el train y muestra el test (`src/quotex-research.js` líneas 88–93, `src/quotex-research2.js` líneas 88–102), pero el p-valor es un test binomial normal de una sola regla (líneas 85 y 84). No hay corrección por las demás reglas que se miraron. Con 64 reglas de 200 operaciones y una moneda de verdad, la mejor sale en promedio al **58.3%** (percentil 95: 61%). Con 256 reglas, al **60%**.

**Los cuatro pares del motor se eligieron después de ver el resultado.** El README dice ~58–60% en AUDCAD, AUDCHF, AUDJPY y CADJPY, y `src/quotex-engine-tri.js` línea 16 opera exactamente esos cuatro, con `K=3`, `W=30` y expiración 120 s, que es una celda de la grilla (`k` en {1.5, 2, 2.5, 3} × `w` en {30, 120}, más la familia delta). El promedio de los mejores 4 de 13 pares, si cada uno es una moneda de 80 operaciones, es **56%** (percentil 95: 59%). Con 150 operaciones, **54%** (percentil 95: 57%). Un 58–60% en los cuatro mejores pares cabe en el ruido si la muestra por par es corta, y deja de caber cómodo solo si cada par tiene del orden de 150 operaciones o más. El repo no guarda ese conteo. `cherry()` en `src/quotex-sr-research.js` líneas 138–142 hace explícito el mismo recorte (quedarse con los activos que en train superan un umbral). El README ya dice que ese recorte dio 51.8% en train y 49.9% en test.

**El corte train/test no es un corte de calendario único.** En `src/quotex-research.js` línea 62 y `src/quotex-sr-research.js` línea 112 el corte es el punto medio de cada activo por separado. Al juntar activos, operaciones "test" de un par coinciden en el tiempo con operaciones "train" de otro. Los pares de forex se mueven juntos, así que el test no está limpio del todo. En `src/quotex-research2.js` líneas 57–58 el corte usa el mínimo de los inicios y el máximo de los finales: es la unión de los rangos, no la intersección. Si un par se bajó incompleto, sus primeras velas caen todas en train y las últimas de otro par caen todas en test.

**El resumen "mejor par" redondea.** Línea 101 de `src/quotex-research2.js` reconstruye las ganadas del test como `round(porcentaje × n)` a partir de un porcentaje ya redondeado a un decimal. El error es de una operación por par. No cambia la conclusión; sí muestra que el número agregado no sale de los conteos crudos.

El propio README, en la búsqueda de variantes, dice que la mejor por activo dio 58% en train y 47–50% en test. Esa parte del informe es honesta: el test se cayó. La frase del 58–60% triangular no dice si es train, test o la muestra entera, y es la que pasó al motor.

Las operaciones de pares correlacionados no son ensayos independientes. Un p-valor que las cuenta como si lo fueran queda chico. El comentario de la racha (`src/quotex-engine-streak.js` líneas 1–3: 61% train / 57% test, n=140) tiene intervalo de Wilson **48.9–65.0%** si las 140 son el test. Contra el 55.6% del pago al 80%, p = 0.39. Contra una moneda, p = 0.054. El comentario del código tiene razón: es evidencia débil.

## 4. Los números del README, con intervalo

Se toma n = 430 para la EMA porque el README no separa empates. Si hubo empates, el intervalo real es un poco más ancho.

| Regla (README) | Acierto | Intervalo de Wilson 95% | p de "hay ventaja" vs 55.6% (pago 80%) | vs 53.2% (pago 88%) |
|---|---|---|---|---|
| EMA 1 min | 53.3% (≈229/430) | 48.5–57.9% | 0.84 | 0.51 |
| EMA 2 min | 51.9% | 47.1–56.5% | 0.94 | 0.73 |
| EMA 3 min | 49.5% | 44.8–54.2% | 0.99 | 0.94 |
| EMA 5 min | 46.3% | 41.6–51.0% | 1.00 | 1.00 |

El p es la cola superior: la probabilidad de un acierto tan alto o más si la verdad fuera justo el punto de equilibrio. Ninguna fila muestra ventaja. A 5 minutos el intervalo queda entero por debajo de los dos umbrales: esa expiración es peor que el punto de equilibrio. Contra una moneda, la cola inferior da p = 0.067, así que tampoco está demostrado que sea peor que el azar; sí está demostrado que no paga el spread del pago.

Forward test triangular, 4 ganadas y 10 perdidas:

| Pregunta | Resultado |
|---|---|
| Acierto | 28.6%, Wilson 11.7–54.6% |
| ¿Puede ser un 58% real? | P(X ≤ 4) = **0.025** |
| ¿Puede ser una moneda (50%)? | P(X ≤ 4) = **0.090** |
| ¿Puede ser el 52.4% del año Dukascopy? | P(X ≤ 4) = **0.064** |
| ¿Prueba que es peor que 50%? | No. P(X ≥ 4 \| 50%) = 0.97 |

El intervalo del forward test no llega al 58%. Llega justo hasta el punto de equilibrio de un pago del 83% (el mínimo del motor, 54.6%). Catorce operaciones rechazan el folleto del backtest y no alcanzan para medir la regla.

El Monte Carlo del README (58% de aciertos, pago 85%, escalera, ~51% de llegar a $100) no está en el código. Con la escalera leída como $1 hasta $20, $2 desde $20, $3 desde $30, y así hasta $9 desde $90, 50000 caminos dan **50.2%**. La cuenta cierra **si el 58% es real**. Con apuesta fija de $1 la misma fantasía llega a $100 el **53.6%** de las veces. El 58% es la parte que no está demostrada.

## 5. Por qué el backtest triangular se ve bien y la demo no

Las causas, de mayor a menor, con el tamaño del efecto:

1. **Selección.** La celda `tri_lvl_fade` con K=3, ventana 30 y 2 minutos, en cuatro pares elegidos a ojo entre ~13 cruces y 64 celdas de parámetros × plazo, tiene un acierto esperado cerca de 56–60% aunque la regla sea una moneda (sección 3). El README no publica el test de esa celda antes de elegir los pares.

2. **La serie no es la misma.** El backtest usa cierres históricos alineados por etiqueta de minuto. La demo usa el primer tick del minuto (papel) y el precio de la orden (demo). El README dice que papel y demo coincidieron, con 1–3 segundos de diferencia. Entonces el retraso de 1–3 segundos no es lo que convirtió esas 14 operaciones de ganadoras en perdedoras: el papel, que entra en el primer tick igual que el backtest entra en la apertura, también perdió. Lo que cambia es el precio con el que se arma `z` (cierre de la vela histórica contra último tick en vivo, más el filtro de patas vencidas que solo existe en vivo).

3. **Cierres no simultáneos.** Una dislocación medida con tres últimos ticks desfasados se corrige sola en cuanto llega el tick atrasado. Eso sube el acierto del backtest de velas y no aparece cuando las tres patas están frescas. En Dukascopy, donde cada vela también es el último tick del minuto pero el libro es un solo feed, la misma regla dio 52.4% en el año, no 58%. El 58% no es una propiedad general de "triangular en velas de 1 minuto".

4. **Muestra chica en la demo.** 4/14 es incompatible con 58% al 5% y compatible con 50–52%. No hace falta una historia de ejecución rota para explicar la diferencia: con 14 tiros, 58% y 29% se separan, y 52% y 29% no.

5. **Overfit de régimen.** 45 días eligiendo la cola `|z| ≥ 3` es poca historia para un umbral que casi no ocurre. El año siguiente, en otro feed, no repite el 58%.

## 6. Evaluación nueva

`src/evaluate.js` no modifica los motores. Reglas fijadas el 15 dic 2026, antes de mirar la bajada:

- **Primaria.** Reversión a 1 minuto después de un rendimiento (cierre contra cierre anterior) con `|z| ≥ 2.5` frente a los 60 minutos previos, sin incluir el minuto de la señal. Entrada: apertura del minuto siguiente. Salida: cierre de ese mismo minuto. Pares fijados de antemano: EURUSD, GBPUSD, USDJPY, AUDUSD, USDCAD, USDCHF. Horario 07–21 UTC, lunes a viernes. Una operación a la vez por par.
- **Secundaria, declarada y sin derecho a reemplazar a la primaria.** La misma señal con expiración de 3 minutos.
- **Hora del día.** A las 5 minutos, una sola celda (par × hora × dirección) elegida en el primer 50% del calendario por ser la más lejos de 50%, con al menos 150 operaciones. Tiene que repetir el signo en el 25% siguiente con p < 0.05 contra una moneda y al menos 50 operaciones. Solo entonces se abre el último 25%. Si la validación falla, el examen no se lee.
- **Diagnóstico, no candidato.** La regla triangular del motor, sin retocar K, la ventana, el plazo ni los pares.

Corte por la hora de entrada, sobre la intersección de las series: train hasta el 2026-06-15, validación hasta el 2026-09-14, test hasta el 2026-12-14. El test se mira una vez. Para dar por buena una regla hace falta, en el test y con pago del 80%, que el intervalo de Wilson y el intervalo por remuestreo de días enteros queden los dos por encima de 55.56%, y que el p binomial sea menor que 0.05. El pago del 88% se informa y no alcanza solo.

Ocho archivos de día no se pudieron bajar (HTTP 503 o timeout), sobre todo AUDCAD a fines de nov/dic 2026, más EURUSD 2025-12-22 y GBPUSD 2026-05-18. Esos minutos faltan y la regla los salta. No mueven un 49.9% medido en unas 8000 operaciones.

Resultados (Dukascopy BID, no Quotex):

| Regla | Bloque | Acierto | Intervalo 95% | EV por $1 al 80% |
|---|---|---|---|---|
| Reversión 1 min | Train | 52.1% (8475/16259) | Wilson 51.4–52.9% | −0.059 |
| Reversión 1 min | Validación | 54.1% (4101/7587) | 52.9–55.2% | −0.026 |
| Reversión 1 min | **Test** | **49.9% (3943/7896)** | **48.8–51.0%** (días: 48.6–51.3%) | **−0.097** |
| Reversión 1 min | Año entero, solo descriptivo | 52.0% (16519/31742) | 51.5–52.6% (días: 51.2–52.8%) | −0.061 |
| Reversión 3 min | Test | 50.6% (3619/7152) | 49.4–51.8% | −0.087 |
| Hora del día | Train: USDJPY 18 UTC CALL | 54.2% (n=1480) | — | — |
| Hora del día | Validación | 51.0% (n=741), p vs 50% = 0.30 | puerta cerrada, test no leído | — |
| Triangular del motor | Año entero | 52.4% (4274/8162) | 51.3–53.4% | −0.056 |
| Triangular del motor | Test | 54.6% (1090/1995) | 52.4–56.8% (días: 52.6–56.6%) | −0.016 |

Decisión primaria: **no pasa**. El examen de 1 minuto queda entero por debajo del 53.2% y del 55.6%. La validación al 88% se veía menos mala (54.1%, p = 0.068, intervalo que todavía pisa el 53.2%) y el examen la borró. Por eso el corte existe.

La reversión de ~2 puntos sobre una moneda en el año entero es real (p contra 50% del orden de 10⁻¹³) y el tope del intervalo por días, 52.8%, sigue debajo del punto de equilibrio más fácil (53.2%). El efecto existe y no paga la opción.

La hora elegida en train (54.2%) es lo que se espera del máximo de 84 celdas (6 pares × 14 horas) cuando no hay nada: con 1480 operaciones el error estándar es 1.3 puntos, y el máximo típico de 84 monedas está cerca de 54%. La validación volvió a 51%.

La triangular en el examen da +2.6 centavos por dólar si el pago fuera 88% todo el tiempo, con p = 0.10. No pasa la regla de decisión. El año entero, que es la estimación más precisa de la misma regla congelada, pierde 1.5 centavos incluso al 88% (p = 0.93 de "hay ventaja"). AUDCHF en el examen muestra 57.8% (n=462, intervalo 53.2–62.2%) y en el año 53.6% (n=1896, intervalo 51.4–55.9%). Quedarse solo con AUDCHF es el mismo recorte que produjo los cuatro pares originales. No se hace.

Ninguna regla de esta corrida supera el punto de equilibrio fuera de muestra con significación. Ese es el resultado.

## 7. Riesgo con $5 y apuestas de $1

Ruina = el saldo baja de $1 y no se puede poner la apuesta siguiente. Una ganada suma el pago ($0.80 o $0.88); una pérdida resta $1. Sin empates. Es la probabilidad exacta de absorción en la grilla de centavos, no una simulación. Comprobada contra el caso conocido: con pago 1:1 y 50% de aciertos, ir de $5 a $20 antes de cero da 25%.

Valor esperado por dólar apostado: `acierto × pago − (1 − acierto)`.

| Pago | Acierto | EV por $1 | P(llegar a $20) | P(llegar a $50) |
|---|---|---|---|---|
| 80% | 50% | −0.100 | 1.5% | 0.0009% |
| 80% | 53% | −0.046 | 7.8% | 0.23% |
| 80% | 55% | −0.010 | 18.7% | 4.8% |
| 80% | 56% | +0.008 | 26.5% | 13.7% |
| 80% | 58% | +0.044 | 44.3% | 39.5% |
| 80% | 60% | +0.080 | 61.0% | 59.8% |
| 88% | 50% | −0.060 | 6.0% | 0.094% |
| 88% | 53% | −0.004 | 21.0% | 7.4% |
| 88% | 55% | +0.034 | 37.1% | 29.7% |
| 88% | 56% | +0.053 | 45.6% | 41.5% |
| 88% | 58% | +0.090 | 61.1% | 60.1% |
| 88% | 60% | +0.128 | 73.1% | 72.9% |

Leer la tabla así: $1 es el 20% de la cuenta. Una racha corta de pérdidas la vacía antes de que cualquier ventaja chica alcance a compensar. El acierto que de verdad aparece en los datos (cerca de 50–53%) deja la llegada a $20 entre el 1.5% y el 21%, y la llegada a $50 por debajo del 8% incluso con el pago alto. Un 56%, apenas del lado ganador con pago del 80%, igual pierde la cuenta antes de $20 unas 3 de cada 4 veces.

Subir la apuesta al crecer (la escalera) no arregla un acierto que está debajo del punto de equilibrio: solo hace que la ruina llegue en apuestas más grandes. La escalera del README mejora un poco la chance de $100 **cuando ya se supone un 58% real**. Sin ese 58%, la escalera acelera la pérdida.

## 8. Qué hacer con el saldo

No operarlo con estas reglas. El pago se queda entre 12 y 20 centavos por dólar apostado, y la previsibilidad de corto plazo que se ve en un feed limpio es de unos 2 centavos de acierto por encima de una moneda (52% contra 50%), cuando hace falta 3 a 6 centavos. Catorce operaciones de demo no van a resolver esa diferencia: para distinguir 56% de 50% con un margen usable hacen falta miles de señales, y la cuenta de $5 no sobrevive hasta juntarlas.

Si en el futuro se prueba otra regla, el examen tiene que estar escrito antes de mirarlo: misma entrada en el precio siguiente, el pago real de ese par y esa hora, y un solo vistazo al tramo final. Elegir el par que "dio 57%" en el tramo final es como se armó la lista de cuatro pares.

## Cómo repetir

```bash
node src/evaluate.js --selftest
node src/evaluate.js --download   # Dukascopy, sin clave; hace falta python3
node src/evaluate.js --write      # escribe docs/eval-results.txt
```

El cache de velas queda en `data/` y no se versiona. `--selftest` cubre el punto de equilibrio, la ruina 1:1, el binomial de 4/14, que la entrada es la apertura siguiente, y que una salida puesta a propósito dos minutos más adelante no se cuela en la expiración de 1 minuto.
