package config

import "fmt"

// evmChainIDs gives every network its own number for wallets, so that a transaction from one is worth nothing on another.
// Before mainnet, register the numbers at github.com/ethereum-lists/chains. The same list is in packages/config/src/chains.ts.
var evmChainIDs = map[string]uint64{
	"fliplab-1":         35470,
	"fliplab-testnet-1": 35471,
	"fliplab-local-1":   35472,
}

// EVMChainID returns the number for the chain id in genesis.json.
func EVMChainID(chainID string) (uint64, error) {
	n, ok := evmChainIDs[chainID]
	if !ok {
		return 0, fmt.Errorf("%q is not a network of this software", chainID)
	}
	return n, nil
}

const (
	// BaseDenom is the smallest unit of the native coin. It has 18 decimals, like the token it replaces.
	BaseDenom    = "aflip"
	DisplayDenom = "flip"
	CoinName     = "Fliplab"
	CoinSymbol   = "FLIP"
	// NativeToken is where the native coin is also an ERC-20. Its balances are the coin balances, nothing is wrapped.
	NativeToken = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"
	// MinGasPrice in BaseDenom: one thousand-millionth of a coin per unit of gas.
	MinGasPrice = "1000000000"
)
