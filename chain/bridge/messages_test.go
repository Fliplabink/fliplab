package bridge

import (
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/stretchr/testify/require"
)

func whole(n int64) *big.Int     { return new(big.Int).Mul(big.NewInt(n), big.NewInt(1e18)) }
func addr(b byte) common.Address { return common.BytesToAddress([]byte{b}) }

func set(pairs ...int64) (s SignerSet) {
	for i := 0; i < len(pairs); i += 2 {
		s.Signers = append(s.Signers, addr(byte(pairs[i])))
		s.Powers = append(s.Powers, big.NewInt(pairs[i+1]))
	}
	return s
}

func TestBuildSet(t *testing.T) {
	got, err := buildSet([]validator{
		{Operator: addr(9), Tokens: whole(5)},
		{Operator: addr(1), Key: addr(7), Tokens: whole(3)},
		{Operator: addr(2), Key: addr(7), Tokens: whole(4)},
		{Operator: addr(3), Tokens: big.NewInt(5)}, // less than one coin
	})
	require.NoError(t, err)
	require.Equal(t, set(7, 7, 9, 5), got, "ordered by address, one entry per key")
	_, err = buildSet(nil)
	require.Error(t, err, "an empty set would lock the bridge")
}

func TestDiffers(t *testing.T) {
	old := set(1, 100, 2, 100, 3, 100, 4, 100)
	require.False(t, differs(old, old))
	require.False(t, differs(old, set(1, 200, 2, 200, 3, 200, 4, 200)), "the same shares")
	require.False(t, differs(old, set(1, 102, 2, 100, 3, 100, 4, 100)))
	require.True(t, differs(old, set(1, 130, 2, 100, 3, 100, 4, 100)))
	require.True(t, differs(old, set(1, 100, 2, 100, 3, 100)), "one has left")
	require.True(t, differs(set(1, 10000, 2, 10), set(1, 10000)), "even with little power")
	require.True(t, differs(old, set(1, 100, 2, 100, 3, 100, 4, 100, 5, 100)))
}

func TestSignatureNamesItsEnd(t *testing.T) {
	key, err := crypto.GenerateKey()
	require.NoError(t, err)
	transfer := Transfer{ID: big.NewInt(1), To: addr(5), Amount: whole(2)}
	vault := Domain{vaultDomain, big.NewInt(4663), addr(1)}
	digest := vault.Release(transfer)
	for _, other := range []Domain{{gateDomain, vault.ChainID, vault.Contract}, {vaultDomain, big.NewInt(1), vault.Contract}, {vaultDomain, vault.ChainID, addr(2)}} {
		require.NotEqual(t, digest, other.Release(transfer))
	}
	s, err := sign(key, digest)
	require.NoError(t, err)
	require.Contains(t, []byte{27, 28}, s[64])
	s[64] -= 27
	pub, err := crypto.SigToPub(digest.Bytes(), s)
	require.NoError(t, err)
	require.Equal(t, key.PublicKey, *pub)
}
