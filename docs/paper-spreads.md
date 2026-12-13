# Paper spreads

The owner approved this separate forward experiment on 13 Dec 2026. Open **Paper spreads** at `/spreads` and choose **Start paper trading**. It starts paused on first use. The worker keeps running when you close the browser and remembers your choice across sessions. **Pause entries** keeps exits working. **Close & pause** requests both closing fills and cancels new entries.

The existing Strategies controls, live pilot and alerts operate independently. This worker can only simulate orders. It has no broker order client. The live button stays locked, including after 20 sessions.

## What v2 measures

Five signals compete for one paper position. All use the same spread construction, charges and exits. They can warm up while entries are paused or a position is open. Only a fresh signal received when the book is eligible can request an entry. Each strategy may fill once during the first 90 minutes of the session so the fastest one cannot use all six entries before the others have data. After that, repeats are eligible. Among simultaneous candidates the one with fewer closed trades today goes first. Ties go to the neural forecast, flow, momentum and then the original futures signals, in that order.

### New research signals

**Option momentum** checks the at-the-money call and put separately. The midpoint must rise at least 2% and at least three current bid-ask widths over 30 seconds. Require at least eight classified trades, a recent trade and a signed buy imbalance of at least 30%. Skip when both sides qualify. Chapter 3 of [Egebjerg’s October 2026 dissertation](https://pure.au.dk/ws/portalfiles/portal/477898225/PhD_dissertation_SebastianEgebjerg.pdf#page=111) studies short-horizon delta-hedged SPX option returns. We use the reported positive signs on recent returns and trade imbalance. Our rule uses unhedged mids to pick a directional spread. It does not reproduce the paper’s fitted models or hedge.

**Call and put flow** applies the bullish options imbalance from [Lin, Luo and Shao, August 2026, equation 1](https://shidongshao.github.io/assets/files/Lin_Luo_Shao_OOI.pdf) to the nearest expiry within 75 points of current spot. Sum signed call volume minus signed put volume, then divide by total classified volume. The 30-minute window needs at least 300 active seconds, 100 classified trades on each side, no minute-long gaps and recent trades on both sides. Net call and put flows must have opposite signs. A score of +10% or higher favours calls and −10% or lower favours puts. The paper principally tests next-day US stock returns using exchange data with participant tags. The intraday NIFTY horizon and proxy trade classification are experimental.

For both option signals, a rise in cumulative volume identifies a new print. Count at most the last traded quantity, capped by the volume increase. Prices at or above the preceding ask count as buys and prices at or below the preceding bid count as sells. Discard inside-spread prints, stale quotes, wide books and the first observation after a volume reset. The feed cannot identify market makers or opening trades. This estimate can misclassify trades when quotes move between packets.

**Five-minute neural forecast** uses the extreme learning machine in [Cheng, Cheng and Liu, May 2025](https://arxiv.org/abs/2505.09551). Thirty fixed, seeded sine units transform five-second spot and futures changes, current and previous futures queue imbalance, the spread and its change. The output layer uses incremental ridge regression with penalty 4. Each example waits five minutes for a fresh NIFTY observation. Skip ties and outcomes more than two seconds late. Use +1 for up and −1 for down. At least 60 completed examples and ten in each direction are required before an absolute score of 0.5 can signal. Scores are not probabilities. The five-minute labels overlap, so 60 examples are not 60 independent trials.

The paper used longer stock histories. This smaller model learns only within the current live session. Expect at least ten minutes of warm-up. The model and both option windows reset on worker restart, recorded feed gap or new session. Model training uses no saved market history, external service or additional API key. All thresholds here are fixed experiment choices. No cited paper demonstrates profitability for these NIFTY spreads after costs.

### Original signals

Both original signals use the nearest NIFTY future's best bid and ask. The worker samples the latest book about every 250 ms and counts a timestamp once. It uses up to five seconds of observations.

- **Queue pressure** follows a move of at least 0.5 in the futures midpoint across four observations spanning at least 600 ms. All four need at least 70% of the displayed quantity on the bid for an upward move, or on the ask for a downward move. [Gould and Bonart](https://arxiv.org/abs/1512.03492) studied the direction of the next price change on Nasdaq stocks.
- **Price recovery** looks for a jump of at least three index points and four times the starting spread. At the extreme, depth on the depleted side must have at least halved. Trade the rebound once the price has retraced 25–75%, depth has recovered and the spread is within 0.05 of its starting width or narrower. The observation window must span three seconds. [Xu and colleagues](https://arxiv.org/abs/1602.00731) studied how liquidity returns after shocks on Chinese stock books.

These studies motivate the questions. The thresholds and holding period are experimental choices. Neither paper establishes profitability for NIFTY spreads. The snapshots cannot identify individual orders, cancellations or queue priority. Queue pressure has priority if both original signals fire.

## Orders and risk

Buy the nearest-expiry contract closest to spot, within 25 points. Sell a matching contract 50 points further out, with identical expiry and lot size. Rising signals use a [bull call spread](https://www.optionseducation.org/strategies/all-strategies/bull-call-spread-debit-call-spread), falling signals a [bear put spread](https://www.optionseducation.org/strategies/all-strategies/bear-put-spread). The short leg always has a matching long leg. The expiry payoff limits gross loss to the debit. Early closing costs and poor quotes can make the realized loss larger.

Each entry and exit waits for both books to update after the request. The simulation fills one lot together at the displayed ask for buys and bid for sells, with ₹0.05 adverse slippage per unit per order. Each side needs enough quantity. Quotes must be at most two seconds old and no more than 750 ms apart. Entries expire in two seconds. An exit waits for usable quotes even if the trigger has passed. The paper model assumes simultaneous fills and does not simulate partial execution, broker margin checks or legging risk. Net results deduct the shared [Dhan charge estimates](../src/lib/trading/charges.ts) on all four orders. See [Dhan pricing](https://dhan.co/pricing/).

| Rule | Version 2 |
|---|---|
| Entry | 10 minutes after open until 45 minutes before close, normally 09:25–14:45 IST. Both spot and futures must be fresh. Futures spread at most 2 points |
| Size and price | One lot, one spread, ₹2,250 maximum debit. Buy value up to ₹25,000. Each bid at least ₹5, each spread at most 3% of bid |
| Cost checks | Immediate liquidation loss below ₹200. Width less debit and estimated charges must leave at least ₹600. Debit plus fees must fit the remaining daily loss budget |
| Exit | ₹400 loss or ₹600 profit after costs, 10 minutes held, a sustained feed or liquidity gap, manual close, or 20 minutes before close, normally 15:10 IST |
| Session | ₹3,000 daily loss trigger including the open mark, three consecutive losses, six entries maximum, two minutes between exit and next entry |

Stops are triggers. They cannot guarantee a price. If an exit cannot fill by the close, the position stays visible as incomplete. The worker disarms at date rollover. It never substitutes tomorrow's price. A write failure pauses entries and retries. Restart restores saved positions and pending exits, discards unfilled entry ideas and rebuilds signals from fresh observations.

A session counts for a signal only after the market closes with at least one closed trade by that signal and no unresolved position that day. The page shows net rupees, wins and closed-trade drawdown by signal, the combined day total and individual fills. Counts for the five-signal book start at v2. Earlier trades stay in history and count toward the same day’s risk limits. An incomplete session makes cumulative results provisional. A few days are useful for checking operation. The [full gate](engine-plan.md#go-live-gate), baseline comparisons, explicit owner approval and separate authorization for real spreads would still be required. There is no backtest or replay control here.

## Running the worker

1. Run the existing recording engine as usual. On the same host and from the same checkout run `npm run spreads`. It reads the current IST day's main journal through a read-only handle. On startup it reads contract descriptions from the beginning and ignores all prices before startup. It never opens a Dhan socket or requests subscriptions. Replay frames do not enter the live journal.
2. Use the same `ENGINE_DATA_DIR` and `ENGINE_TOKEN` as the recorder. The worker binds only to loopback. With `ENGINE_PORT=3101` the worker uses port 3111 and the dev ledger. Otherwise it uses 3110 and the main ledger. `SPREAD_PORT` overrides the worker port. Run one writer per ledger. The worker stores session rows through DuckDB at `spreads/{dev|main}/v2.parquet` in the configured file store. When v2 is absent the worker imports the v1 book, including its entry switch and any open position. It leaves the v1 file intact. Restart only the spreads worker to pick up new signals.
3. Local Next.js uses the matching loopback port. For deployment, the [systemd unit](../deploy/option-trader-spreads.service) uses the same directory and user as the recorder. Install it separately on the VM after the owner pushes the code. The existing service needs no restart.
4. For Vercel, follow the [server setup rules](server-setup.md) for outward changes. Add the following exact path handler to the HTTPS site before Caddy's fallback, after authorization. Set `SPREAD_URL` on Vercel to the HTTPS origin and use the same `ENGINE_TOKEN`. No additional public port is needed. The app derives a separate credential and checks the web session before forwarding commands.

```caddy
handle /paper-spreads {
    reverse_proxy 127.0.0.1:3110
}
```

Confirm that an unauthenticated request returns 401 and that the signed-in page shows a worker timestamp. The calendar currently covers 2026. New entries stop in uncovered years until the shared calendar is updated.

Run `node --test src/spread-desk/*.test.ts` for synthetic books, journal frames and temporary Parquet files.
