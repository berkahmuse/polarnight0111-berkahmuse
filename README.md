# Polar Night — volatility-scaled mean reversion

![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)
![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/berkahmuse/polarnight0111-berkahmuse/rank.svg)
![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/berkahmuse/polarnight0111-berkahmuse/reward.svg)

Entry for the [Polar Night SOL Hourly Sprint](https://make.fun/c/u-gentle-badger-68-polar-night-sol-c2a96242) on [make.fun](https://make.fun).

## Strategy

Cash is the default state; exposure is earned by dislocation. On hourly bars
across the seven-symbol Solana universe, the bot measures each symbol's
stretch: the distance of its latest log close from the mean of its last 24
log closes, normalised by its RMS hourly volatility. It buys symbols stretched
more than 1.15 standardised units below their mean — skipping steep slides
unless the stretch is extreme — and sizes each position inversely to the
symbol's volatility relative to the universe median, scaled by dip depth and
by a market-regime factor (halved in a broad downtrend, raised in a broad
uptrend).

Positions exit when the stretch heals, on a −6% stop, on a +12% take (+25%
when the market trends up, where the exit stretch also widens so winners can
run), or after 18 bars if mostly healed. Losing exits cool the symbol down
for 9 bars; winning exits for 2. In a confirmed uptrend with idle cash,
laggards are bought even without a dip so a rally is not watched from the
sidelines. A late activity floor relaxes entries only if fewer than 8 trades
have filled by bar 52, keeping the entry inside the guardrails.

## Layout

- `main.ts` — the bot, speaking the `agent-fun/bars-replay/v1` protocol.
- `vendor/makefun-bars.ts` — the competition SDK shim, vendored as the kit
  baselines do.

Run locally with the kit's `grade-local` command against this repository.
