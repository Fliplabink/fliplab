package main

import (
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/crypto/keyring"
	sdk "github.com/cosmos/cosmos-sdk/types"
	cryptocodec "github.com/cosmos/evm/crypto/codec"
	"github.com/cosmos/evm/crypto/hd"
)

// The words of a key must open the same address in an ordinary Ethereum wallet. These words are public test words.
func TestWordsOpenTheSameAddressInWallets(t *testing.T) {
	setupSDKConfig()
	registry := codectypes.NewInterfaceRegistry()
	cryptocodec.RegisterInterfaces(registry)
	ring := keyring.NewInMemory(codec.NewProtoCodec(registry), hd.EthSecp256k1Option())
	key, err := ring.NewAccount("a", "test test test test test test test test test test test junk", "", sdk.GetConfig().GetFullBIP44Path(), hd.EthSecp256k1)
	if err != nil {
		t.Fatal(err)
	}
	address, err := key.GetAddress()
	if err != nil {
		t.Fatal(err)
	}
	if got := common.BytesToAddress(address).Hex(); got != "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" {
		t.Fatalf("the words open %s", got)
	}
}
