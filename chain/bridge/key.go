package bridge

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"
)

// NameKey tells the gate which key signs for a validator, and returns once that is in a block. It must be sent by the
// validator's operator key. Until it is done, the operator key itself counts as the bridge key.
func NameKey(ctx context.Context, node string, gate common.Address, operator *ecdsa.PrivateKey, key common.Address) error {
	if key == (common.Address{}) {
		return errors.New("the bridge key is the zero address")
	}
	c, err := ethclient.DialContext(ctx, node)
	if err != nil {
		return err
	}
	defer c.Close()
	id, err := c.ChainID(ctx)
	if err != nil {
		return err
	}
	me := crypto.PubkeyToAddress(operator.PublicKey)
	named := func() (common.Address, error) {
		out, err := call(ctx, c, gate, nil, "bridgeKey", me)
		if err != nil {
			return common.Address{}, err
		}
		return out[0].(common.Address), nil
	}
	now, err := named()
	if err != nil {
		return fmt.Errorf("the gate at %s: %w", gate, err)
	}
	if now == key {
		return nil
	}
	r := &Relay{cfg: Config{Key: operator}, me: me}
	if err := r.send(ctx, &end{name: "gate", domain: Domain{gateDomain, new(big.Int).Set(id), gate}, clients: []*ethclient.Client{c}}, "setBridgeKey", key); err != nil {
		return err
	}
	if now, err = named(); err != nil {
		return err
	}
	if now != key {
		return fmt.Errorf("the gate names %s, not %s", now, key)
	}
	return nil
}
