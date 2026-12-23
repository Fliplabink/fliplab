package issuance

import (
	"encoding/json"
	"math/big"
	"testing"

	"github.com/stretchr/testify/require"
)

func e18(n int64) *big.Int {
	return new(big.Int).Mul(big.NewInt(n), new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil))
}

func TestScheduleHalvesFiveTimesAndThenStays(t *testing.T) {
	const start = 1_800_000_000
	daily := e18(100_000)
	require.Zero(t, Scheduled(daily, start, start-5).Sign())
	require.Equal(t, daily, Scheduled(daily, start, start+86400))
	want := new(big.Int)
	for era := int64(0); era < 8; era++ {
		rate := new(big.Int).Rsh(daily, uint(min(era, Halvings)))
		want.Add(want, new(big.Int).Mul(rate, big.NewInt(730)))
		require.Equal(t, want, Scheduled(daily, start, start+(era+1)*EraSeconds), "era %d", era)
	}
}

func TestBlocksAddUpToTheSchedule(t *testing.T) {
	const start = 1_800_000_000
	daily := big.NewInt(1_000_003) // does not divide evenly
	sum, last := new(big.Int), int64(start)
	for now := int64(start); now < start+EraSeconds+3*86400; now += 3557 {
		sum.Add(sum, Due(daily, start, last, now))
		last = now
	}
	require.Equal(t, Scheduled(daily, start, last), sum)
}

func TestAStandstillEarnsAtMostAnHour(t *testing.T) {
	daily := e18(24)
	require.Equal(t, e18(1), Due(daily, 1000, 1000, 1000+30*86400))
	require.Zero(t, Due(daily, 1000, 5000, 5000).Sign())
	require.Zero(t, Due(daily, 1000, 5000, 4000).Sign())
	require.Zero(t, Due(daily, 1_000_000, 5000, 6000).Sign(), "before the start")
}

func TestSplitLosesNothing(t *testing.T) {
	for _, n := range []int64{0, 1, 7, 9_999, 1_000_001} {
		a, b := Split(big.NewInt(n), 1500)
		require.Equal(t, n, new(big.Int).Add(a, b).Int64())
	}
}

func TestGenesisIsChecked(t *testing.T) {
	good := Genesis{Denom: "atoken", DailyRate: "5", StartTime: 1, ValidatorBps: 1500, Reserve: "0x00000000000000000000000000000000000000A1"}
	require.NoError(t, good.Validate())
	require.NoError(t, Genesis{}.Validate(), "off")
	for name, change := range map[string]func(*Genesis){
		"rate":    func(g *Genesis) { g.DailyRate = "-1" },
		"denom":   func(g *Genesis) { g.Denom = "" },
		"start":   func(g *Genesis) { g.StartTime = 0 },
		"split":   func(g *Genesis) { g.ValidatorBps = 10_001 },
		"reserve": func(g *Genesis) { g.Reserve = "0x0000000000000000000000000000000000000000" },
	} {
		g := good
		change(&g)
		require.Error(t, g.Validate(), name)
	}
	raw, err := json.Marshal(good)
	require.NoError(t, err)
	var back Genesis
	require.NoError(t, json.Unmarshal(raw, &back))
	require.Equal(t, good, back)
}
