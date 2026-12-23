// Package bridge is the program with which each validator serves the bridge. It watches both ends, signs what it has seen
// itself, publishes the signatures on our chain, and can also carry finished transfers to the other end.
package bridge

import (
	"bytes"
	"crypto/ecdsa"
	"fmt"
	"math/big"
	"sort"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
)

var (
	domainType  = crypto.Keccak256([]byte("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"))
	releaseType = crypto.Keccak256([]byte("Release(uint256 id,address to,uint256 amount)"))
	signersType = crypto.Keccak256([]byte("SetSigners(uint256 epoch,address[] signers,uint256[] powers)"))
)

// Names in the signing domains of the two contracts. They keep a signature for one end from working at the other.
const (
	vaultDomain = "infer/swap-vault/v1"
	gateDomain  = "infer/native-gate/v1"
)

// Domain is the part of a signed message that ties it to one contract on one chain. Messages are always put together here,
// never taken from a server, so that a server cannot get a signature for something else.
type Domain struct {
	Name     string
	ChainID  *big.Int
	Contract common.Address
}

func word(n *big.Int) []byte { return math.U256Bytes(new(big.Int).Set(n)) }

func (d Domain) digest(structHash []byte) common.Hash {
	separator := crypto.Keccak256(domainType, crypto.Keccak256([]byte(d.Name)), crypto.Keccak256([]byte("1")), word(d.ChainID),
		common.LeftPadBytes(d.Contract.Bytes(), 32))
	return crypto.Keccak256Hash([]byte{0x19, 0x01}, separator, structHash)
}

// Transfer is something that came in at one end and is due at the other.
type Transfer struct {
	ID     *big.Int
	To     common.Address
	Amount *big.Int
}

// Release is the message that allows an end to pay out a transfer.
func (d Domain) Release(t Transfer) common.Hash {
	return d.digest(crypto.Keccak256(releaseType, word(t.ID), common.LeftPadBytes(t.To.Bytes(), 32), word(t.Amount)))
}

// SignerSet is the list of bridge signers with their voting power, ordered by address.
type SignerSet struct {
	Signers []common.Address
	Powers  []*big.Int
}

// SetSigners is the message that hands an end over to a new set.
func (d Domain) SetSigners(epoch *big.Int, s SignerSet) common.Hash {
	var signers, powers []byte
	for i, a := range s.Signers {
		signers = append(signers, common.LeftPadBytes(a.Bytes(), 32)...)
		powers = append(powers, word(s.Powers[i])...)
	}
	return d.digest(crypto.Keccak256(signersType, word(epoch), crypto.Keccak256(signers), crypto.Keccak256(powers)))
}

func sign(key *ecdsa.PrivateKey, digest common.Hash) ([]byte, error) {
	s, err := crypto.Sign(digest.Bytes(), key)
	if err != nil {
		return nil, err
	}
	s[64] += 27
	return s, nil
}

const (
	maxSigners = 100
	// changeBps is how far voting power has to move, summed over all validators, before the ends are updated.
	changeBps = 500
	bps       = 10_000
)

// validator is a bonded validator with the key it uses for the bridge.
type validator struct {
	Operator common.Address
	Key      common.Address // zero: the operator's own address
	Tokens   *big.Int
}

// buildSet turns bonded validators into signers. Power is counted in whole coins. If two validators name the same key, the
// key counts once with the power of both.
func buildSet(list []validator) (SignerSet, error) {
	unit := new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil)
	sums := map[common.Address]*big.Int{}
	for _, v := range list {
		key := v.Key
		if key == (common.Address{}) {
			key = v.Operator
		}
		power := new(big.Int).Div(v.Tokens, unit)
		if power.Sign() == 0 {
			continue
		}
		if sums[key] == nil {
			sums[key] = new(big.Int)
		}
		sums[key].Add(sums[key], power)
	}
	if len(sums) == 0 || len(sums) > maxSigners {
		return SignerSet{}, fmt.Errorf("%d signers cannot run the bridge", len(sums))
	}
	var s SignerSet
	for a := range sums {
		s.Signers = append(s.Signers, a)
	}
	sort.Slice(s.Signers, func(i, j int) bool { return bytes.Compare(s.Signers[i][:], s.Signers[j][:]) < 0 })
	for _, a := range s.Signers {
		s.Powers = append(s.Powers, sums[a])
	}
	return s, nil
}

// differs reports whether shares of the voting power have moved enough to update an end. Someone who joins with little, or a
// few coins more, does not cause a transaction on two chains.
func differs(old, next SignerSet) bool {
	share := func(s SignerSet) map[common.Address]*big.Int {
		total, out := new(big.Int), map[common.Address]*big.Int{}
		for _, p := range s.Powers {
			total.Add(total, p)
		}
		for i, a := range s.Signers {
			if total.Sign() > 0 {
				n := new(big.Int).Mul(s.Powers[i], big.NewInt(bps))
				out[a] = n.Div(n, total)
			}
		}
		return out
	}
	was, is := share(old), share(next)
	moved := new(big.Int)
	for a, n := range is {
		if was[a] == nil {
			was[a] = new(big.Int)
		}
		moved.Add(moved, new(big.Int).Abs(new(big.Int).Sub(n, was[a])))
	}
	for a, n := range was {
		if is[a] == nil {
			// Whoever has left must not keep a say, however small.
			if n.Sign() > 0 {
				return true
			}
		}
	}
	return moved.Cmp(big.NewInt(changeBps)) >= 0
}
