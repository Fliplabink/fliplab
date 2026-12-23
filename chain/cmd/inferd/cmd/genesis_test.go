package cmd

import (
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/stretchr/testify/require"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/fliplabink/fliplab/chain/app/config"
)

func TestSwapBalances(t *testing.T) {
	a, b, own := common.HexToAddress("0xb1"), common.HexToAddress("0xa2"), common.HexToAddress("0xc3")
	blocked := map[string]bool{sdk.AccAddress(own.Bytes()).String(): true}
	got, total := swapBalances([]vaultLock{
		{From: a, To: a, Amount: big.NewInt(5)},
		{From: a, To: b, Amount: big.NewInt(7)},
		{From: b, To: b, Amount: big.NewInt(100), Refunded: true},
		{From: a, To: own, Amount: big.NewInt(11)},
		{From: b, To: common.HexToAddress(config.NativeToken), Amount: big.NewInt(1)},
	}, blocked)
	require.Equal(t, []swapBalance{{b.Hex(), "8"}, {a.Hex(), "16"}}, got)
	require.EqualValues(t, 24, total.Int64())
}
