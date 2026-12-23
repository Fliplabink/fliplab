// Package issuance creates the chain's block rewards. It is the only code in the chain that can create coins of the
// native denomination. The schedule is written in genesis and no transaction or vote can change it: only a new version of
// the software, run by the validators, can.
package issuance

import "math/big"

const (
	// EraSeconds is how long one rate lasts before it halves. The same constant as in RewardReserve.sol.
	EraSeconds = 730 * 86400
	// Halvings is how often the rate halves. After that it stays at 1/32 of the first rate.
	Halvings = 5
	// MaxGapSeconds limits what one block can create. Time during which the chain stood still earns nothing beyond it, and
	// a wrong clock cannot create more than an hour's worth at once.
	MaxGapSeconds = 3600

	daySeconds = 86400
	bpsScale   = 10_000
)

// Scheduled returns the total created from `start` until `now` at a first daily rate of `daily0`, rounded down.
func Scheduled(daily0 *big.Int, start, now int64) *big.Int {
	total := new(big.Int)
	if now <= start {
		return total
	}
	left := now - start
	// Added up in 1/32 of the daily rate, so that the halvings round only once, at the end.
	for era := 0; left > 0; era++ {
		span := left
		if era < Halvings && span > EraSeconds {
			span = EraSeconds
		}
		total.Add(total, big.NewInt(span<<(Halvings-min(era, Halvings))))
		left -= span
	}
	total.Mul(total, daily0)
	return total.Div(total, big.NewInt(daySeconds<<Halvings))
}

// Due returns what a block at `now` creates when the block before it was at `last`.
func Due(daily0 *big.Int, start, last, now int64) *big.Int {
	if now <= last {
		return new(big.Int)
	}
	from := max(last, now-MaxGapSeconds)
	return new(big.Int).Sub(Scheduled(daily0, start, now), Scheduled(daily0, start, from))
}

// Split divides an amount into the validators' part, rounded down, and the rest.
func Split(amount *big.Int, validatorBps int64) (validators, reserve *big.Int) {
	validators = new(big.Int).Mul(amount, big.NewInt(validatorBps))
	validators.Div(validators, big.NewInt(bpsScale))
	return validators, new(big.Int).Sub(amount, validators)
}
