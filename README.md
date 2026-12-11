# Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid

![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/veneraxyz/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry-v1/rank.svg)
![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/veneraxyz/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry-v1/reward.svg)

Repository: veneraxyz/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry-v1

## Strategy

Most pump.fun curves die and every round trip pays curve plus transaction
fees, so activity itself is a cost. The bot is deliberately selective: it
waits until a young curve has real SOL depth (roughly 4–45 SOL, well clear
of graduation), heavy recent buy flow from many distinct buyers, and
strong-but-not-vertical momentum close to its recent peak. It then takes
one small, roughly flat-sized position per coin — 0.03 to 0.06 SOL in
practice, hard-capped at 0.07 SOL and at most 85% of the per-reply size
cap, total exposure capped near 0.42 SOL of the 10 SOL capital — and never
averages down or re-enters a coin it has already traded. A whole-window
buy budget, a minimum gap between entries, and at most one new entry per
batch keep the sprint to a few dozen considered trades instead of hundreds
of correlated bets on the same pump wave.

Every position carries hard exits: a tight stop-loss near −12%, a partial
profit-take that banks half near +20%, a take-profit near +40% for the
runner, a trailing stop that arms at +18% and exits 10% under the peak, a
soft time exit around 10 minutes unless the trade is clearly working, a
hard time exit around 24 minutes, an inactivity exit, and a flow-reversal
exit when recent sells swamp buys. If the pace of distinct round trips
lags what the 20-coin bar needs late in the six-hour window, the entry
filters relax in bounded steps — never below real depth, buy-dominated
flow, several distinct buyers, and non-negative momentum — so pace pressure
never buys a weak signal. If drawdown deepens, sizes drop to the minimum
and then new entries stop unless the bar is still unmet.

The bot is deterministic — decisions depend only on batch contents, with
no clock, randomness, network, or environment reads — and uses only the
vendored SDK shim in `vendor/makefun-bot.ts`. Paper trading only; no real
funds move. More about the competition at https://make.fun.
