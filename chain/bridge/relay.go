package bridge

import (
	"context"
	"crypto/ecdsa"
	_ "embed"
	"errors"
	"fmt"
	"math/big"
	"reflect"
	"strings"
	"time"

	ethereum "github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"cosmossdk.io/log/v2"
)

//go:embed abi.json
var abiJSON string

var contractABI = func() abi.ABI {
	a, err := abi.JSON(strings.NewReader(abiJSON))
	if err != nil {
		panic(err)
	}
	return a
}()

var stakingPrecompile = common.HexToAddress("0x0000000000000000000000000000000000000800")

const (
	pageSize = 100
	// A transfer that cannot be paid out is tried again after this time.
	retryAfter = 10 * time.Minute
	callLimit  = 30 * time.Second
	sendLimit  = 2 * time.Minute
)

// Config is what an operator sets.
type Config struct {
	// Home is the JSON-RPC address of the operator's own node. It is trusted, so it must be their own.
	Home string
	// Away are RPC addresses of Robinhood Chain. All of them must give the same answer before anything is signed.
	Away        []string
	Vault, Gate common.Address
	Key         *ecdsa.PrivateKey
	// Deliver also sends finished transfers to both ends and pays for it.
	Deliver bool
	// AwayBlock is the block of Robinhood Chain that is read. Anything but the finalized one is for local test chains.
	AwayBlock rpc.BlockNumber
	// SetEvery is how many blocks of our chain lie between two looks at the validators.
	SetEvery uint64
	Interval time.Duration
	Log      log.Logger
}

// end is one of the two contracts, together with the servers it is read through.
type end struct {
	name    string
	domain  Domain
	clients []*ethclient.Client
	block   func(context.Context, *ethclient.Client) (*big.Int, error)
}

type Relay struct {
	cfg     Config
	me      common.Address
	home    *end
	away    *end
	cursor  map[*end]uint64
	retryAt map[common.Hash]time.Time
	// paid remembers transfers behind one that is still open, so that they are not asked for again and again.
	paid map[*end]map[uint64]bool
}

func New(ctx context.Context, cfg Config) (*Relay, error) {
	if cfg.Key == nil || len(cfg.Away) == 0 || cfg.SetEvery == 0 || cfg.Interval <= 0 {
		return nil, errors.New("the bridge needs a key, an RPC address of Robinhood Chain and intervals")
	}
	dial := func(urls ...string) (list []*ethclient.Client, id *big.Int, err error) {
		for _, u := range urls {
			c, err := ethclient.DialContext(ctx, u)
			if err != nil {
				return nil, nil, err
			}
			got, err := c.ChainID(ctx)
			if err != nil {
				return nil, nil, err
			}
			if id != nil && got.Cmp(id) != 0 {
				return nil, nil, fmt.Errorf("the RPC servers belong to different chains, %s and %s", id, got)
			}
			list, id = append(list, c), got
		}
		return list, id, nil
	}
	home, homeID, err := dial(cfg.Home)
	if err != nil {
		return nil, fmt.Errorf("own node: %w", err)
	}
	away, awayID, err := dial(cfg.Away...)
	if err != nil {
		return nil, fmt.Errorf("Robinhood Chain: %w", err)
	}
	r := &Relay{cfg: cfg, me: crypto.PubkeyToAddress(cfg.Key.PublicKey), cursor: map[*end]uint64{}, retryAt: map[common.Hash]time.Time{}}
	r.home = &end{name: "gate", domain: Domain{gateDomain, homeID, cfg.Gate}, clients: home,
		// A block of our chain is final as soon as it exists.
		block: func(ctx context.Context, c *ethclient.Client) (*big.Int, error) {
			n, err := c.BlockNumber(ctx)
			return new(big.Int).SetUint64(n), err
		}}
	r.away = &end{name: "vault", domain: Domain{vaultDomain, awayID, cfg.Vault}, clients: away,
		block: func(ctx context.Context, c *ethclient.Client) (*big.Int, error) {
			h, err := c.HeaderByNumber(ctx, big.NewInt(cfg.AwayBlock.Int64()))
			if err != nil {
				return nil, err
			}
			return h.Number, nil
		}}
	r.paid = map[*end]map[uint64]bool{r.home: {}, r.away: {}}
	// One look at each contract, so that a wrong address stops the program now and not at the first transfer.
	probe := Transfer{ID: new(big.Int), To: r.me, Amount: big.NewInt(1)}
	for _, e := range []*end{r.home, r.away} {
		out, err := e.read(ctx, nil, "releaseDigest", probe.ID, probe.To, probe.Amount)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", e.name, err)
		}
		if common.Hash(out[0].([32]byte)) != e.domain.Release(probe) {
			return nil, fmt.Errorf("%s at %s is not the contract this program is made for", e.name, e.domain.Contract)
		}
	}
	return r, nil
}

func call(ctx context.Context, c *ethclient.Client, to common.Address, block *big.Int, method string, args ...any) ([]any, error) {
	ctx, cancel := context.WithTimeout(ctx, callLimit)
	defer cancel()
	data, err := contractABI.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	raw, err := c.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, block)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	return contractABI.Unpack(method, raw)
}

// read asks every server and fails unless all agree. Without a block it reads the newest one the end allows.
func (e *end) read(ctx context.Context, block *big.Int, method string, args ...any) ([]any, error) {
	if block == nil {
		var err error
		if block, err = e.height(ctx); err != nil {
			return nil, err
		}
	}
	var first []any
	for i, c := range e.clients {
		out, err := call(ctx, c, e.domain.Contract, block, method, args...)
		if err != nil {
			return nil, err
		}
		if i == 0 {
			first = out
		} else if !reflect.DeepEqual(first, out) {
			return nil, fmt.Errorf("the RPC servers disagree about %s at block %s", method, block)
		}
	}
	return first, nil
}

// height is the newest usable block that every server has.
func (e *end) height(ctx context.Context) (*big.Int, error) {
	var lowest *big.Int
	for _, c := range e.clients {
		n, err := e.block(ctx, c)
		if err != nil {
			return nil, fmt.Errorf("%s block: %w", e.name, err)
		}
		if lowest == nil || n.Cmp(lowest) < 0 {
			lowest = n
		}
	}
	return lowest, nil
}

func (e *end) number(ctx context.Context, block *big.Int, method string) (*big.Int, error) {
	out, err := e.read(ctx, block, method)
	if err != nil {
		return nil, err
	}
	return out[0].(*big.Int), nil
}

func (e *end) signers(ctx context.Context) (SignerSet, error) {
	out, err := e.read(ctx, nil, "signers")
	if err != nil {
		return SignerSet{}, err
	}
	return SignerSet{Signers: out[0].([]common.Address), Powers: out[1].([]*big.Int)}, nil
}

// latest reads the newest state of one server. Good enough to avoid useless transactions, never to sign something.
func (e *end) latest(ctx context.Context, method string, args ...any) ([]any, error) {
	return call(ctx, e.clients[0], e.domain.Contract, nil, method, args...)
}

// Run works until the context ends. A failed round is logged and tried again.
func (r *Relay) Run(ctx context.Context) error {
	r.cfg.Log.Info("bridge started", "signer", r.me.Hex(), "deliver", r.cfg.Deliver, "servers", len(r.away.clients))
	for {
		for _, step := range []struct {
			name string
			do   func(context.Context) error
		}{
			{"to our chain", func(ctx context.Context) error { return r.transfers(ctx, r.away, r.home) }},
			{"to Robinhood Chain", func(ctx context.Context) error { return r.transfers(ctx, r.home, r.away) }},
			{"signers of the gate", func(ctx context.Context) error { return r.handOver(ctx, r.home) }},
			{"signers of the vault", func(ctx context.Context) error { return r.handOver(ctx, r.away) }},
		} {
			if err := step.do(ctx); err != nil && ctx.Err() == nil {
				r.cfg.Log.Error("bridge step failed", "step", step.name, "err", err)
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(r.cfg.Interval):
		}
	}
}

type lockRow struct {
	From     common.Address
	To       common.Address
	Amount   *big.Int
	Refunded bool
}

type exitRow struct {
	From   common.Address
	To     common.Address
	Amount *big.Int
}

// page reads transfers that came in at an end, from number `start` on.
func (r *Relay) page(ctx context.Context, from *end, block *big.Int, start uint64) (list []Transfer, err error) {
	method := map[*end]string{r.away: "locks", r.home: "exits"}[from]
	out, err := from.read(ctx, block, method, new(big.Int).SetUint64(start), big.NewInt(pageSize))
	if err != nil {
		return nil, err
	}
	add := func(i int, to common.Address, amount *big.Int) {
		list = append(list, Transfer{ID: new(big.Int).SetUint64(start + uint64(i)), To: to, Amount: amount}) //nolint:gosec // an index
	}
	if from == r.away {
		for i, l := range *abi.ConvertType(out[0], new([]lockRow)).(*[]lockRow) {
			add(i, l.To, l.Amount)
		}
	} else {
		for i, x := range *abi.ConvertType(out[0], new([]exitRow)).(*[]exitRow) {
			add(i, x.To, x.Amount)
		}
	}
	return list, nil
}

func (r *Relay) transfers(ctx context.Context, from, to *end) error {
	block, err := from.height(ctx)
	if err != nil {
		return err
	}
	if _, ok := r.cursor[from]; !ok {
		r.cursor[from] = 0
		if from == r.away {
			// Locks from before the start were paid in the first block.
			n, err := from.number(ctx, block, "genesisCount")
			if err != nil {
				delete(r.cursor, from)
				return err
			}
			r.cursor[from] = n.Uint64()
		}
	}
	paidSoFar := true
	for start := r.cursor[from]; ; {
		list, err := r.page(ctx, from, block, start)
		if err != nil {
			return err
		}
		for _, t := range list {
			id := t.ID.Uint64()
			if !r.paid[from][id] {
				out, err := to.latest(ctx, "released", t.ID)
				if err != nil {
					return err
				}
				r.paid[from][id] = out[0].(bool)
			}
			if r.paid[from][id] {
				if paidSoFar {
					r.cursor[from] = id + 1
					delete(r.paid[from], id)
				}
				continue
			}
			paidSoFar = false
			if err := r.serve(ctx, to, to.domain.Release(t), "release", t.ID, t.To, t.Amount); err != nil {
				return fmt.Errorf("transfer %s: %w", t.ID, err)
			}
		}
		if len(list) < pageSize {
			return nil
		}
		start += pageSize
	}
}

// serve publishes our signature for a message, and carries the message out once enough others have signed.
func (r *Relay) serve(ctx context.Context, to *end, digest common.Hash, method string, args ...any) error {
	power, err := r.home.latest(ctx, "powerOf", r.me)
	if err != nil {
		return err
	}
	if power[0].(*big.Int).Sign() > 0 {
		shared, err := r.home.latest(ctx, "hasShared", digest, r.me)
		if err != nil {
			return err
		}
		if !shared[0].(bool) {
			signature, err := sign(r.cfg.Key, digest)
			if err != nil {
				return err
			}
			if err := r.send(ctx, r.home, "shareSignature", digest, signature); err != nil {
				return err
			}
			r.cfg.Log.Info("signed", "end", to.name, "what", method, "number", args[0])
		}
	}
	if !r.cfg.Deliver || time.Now().Before(r.retryAt[digest]) {
		return nil
	}
	out, err := r.home.latest(ctx, "signaturesFor", digest)
	if err != nil {
		return err
	}
	total, err := to.latest(ctx, "totalPower")
	if err != nil {
		return err
	}
	signed := new(big.Int).Mul(out[1].(*big.Int), big.NewInt(3))
	if signed.Cmp(new(big.Int).Mul(total[0].(*big.Int), big.NewInt(2))) <= 0 {
		return nil
	}
	if err := r.send(ctx, to, method, append(args, out[0])...); err != nil {
		// Paused, over the daily limit, or another validator was faster. None of it may hold up the transfers behind it.
		r.retryAt[digest] = time.Now().Add(retryAfter)
		r.cfg.Log.Info("not delivered yet", "end", to.name, "what", method, "number", args[0], "why", err)
		return nil
	}
	delete(r.retryAt, digest)
	r.cfg.Log.Info("delivered", "end", to.name, "what", method, "number", args[0])
	return nil
}

// send makes a transaction and waits for it.
func (r *Relay) send(ctx context.Context, to *end, method string, args ...any) error {
	ctx, cancel := context.WithTimeout(ctx, sendLimit)
	defer cancel()
	c, target := to.clients[0], to.domain.Contract
	data, err := contractABI.Pack(method, args...)
	if err != nil {
		return err
	}
	gas, err := c.EstimateGas(ctx, ethereum.CallMsg{From: r.me, To: &target, Data: data})
	if err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	nonce, err := c.PendingNonceAt(ctx, r.me)
	if err != nil {
		return err
	}
	head, err := c.HeaderByNumber(ctx, nil)
	if err != nil {
		return err
	}
	tip, err := c.SuggestGasTipCap(ctx)
	if err != nil {
		return err
	}
	if head.BaseFee == nil {
		return errors.New("the chain reports no base fee")
	}
	tx, err := types.SignNewTx(r.cfg.Key, types.LatestSignerForChainID(to.domain.ChainID), &types.DynamicFeeTx{
		ChainID: to.domain.ChainID, Nonce: nonce, To: &target, Data: data, Gas: gas + gas/4, GasTipCap: tip,
		GasFeeCap: new(big.Int).Add(new(big.Int).Mul(head.BaseFee, big.NewInt(2)), tip),
	})
	if err != nil {
		return err
	}
	if err := c.SendTransaction(ctx, tx); err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	for {
		receipt, err := c.TransactionReceipt(ctx, tx.Hash())
		if err == nil {
			if receipt.Status != types.ReceiptStatusSuccessful {
				return fmt.Errorf("%s failed in %s", method, tx.Hash())
			}
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%s: %s is not in a block yet", method, tx.Hash())
		case <-time.After(500 * time.Millisecond):
		}
	}
}

type validatorRow struct {
	OperatorAddress   string
	ConsensusPubkey   string
	Jailed            bool
	Status            uint8
	Tokens            *big.Int
	DelegatorShares   *big.Int
	Description       struct{ Moniker, Identity, Website, SecurityContact, Details string }
	UnbondingHeight   int64
	UnbondingTime     int64
	Commission        *big.Int
	MinSelfDelegation *big.Int
}

type pageRequest struct {
	Key        []byte
	Offset     uint64
	Limit      uint64
	CountTotal bool
	Reverse    bool
}

// validators returns who secures our chain at a block, with their bridge keys.
func (r *Relay) validators(ctx context.Context, block *big.Int) (SignerSet, error) {
	c := r.home.clients[0]
	out, err := call(ctx, c, stakingPrecompile, block, "validators", "BOND_STATUS_BONDED", pageRequest{Key: []byte{}, Limit: maxSigners})
	if err != nil {
		return SignerSet{}, err
	}
	var list []validator
	for _, v := range *abi.ConvertType(out[0], new([]validatorRow)).(*[]validatorRow) {
		if !common.IsHexAddress(v.OperatorAddress) {
			return SignerSet{}, fmt.Errorf("validator address %q", v.OperatorAddress)
		}
		operator := common.HexToAddress(v.OperatorAddress)
		key, err := call(ctx, c, r.cfg.Gate, block, "bridgeKey", operator)
		if err != nil {
			return SignerSet{}, err
		}
		list = append(list, validator{Operator: operator, Key: key[0].(common.Address), Tokens: v.Tokens})
	}
	return buildSet(list)
}

// handOver gives an end to the validators of today. Everyone reads them at the same block, a multiple of SetEvery, and so
// signs the same list.
func (r *Relay) handOver(ctx context.Context, to *end) error {
	height, err := r.home.height(ctx)
	if err != nil {
		return err
	}
	at := height.Uint64() / r.cfg.SetEvery * r.cfg.SetEvery
	if at == 0 {
		return nil
	}
	next, err := r.validators(ctx, new(big.Int).SetUint64(at))
	if err != nil {
		return err
	}
	old, err := to.signers(ctx)
	if err != nil {
		return err
	}
	if !differs(old, next) {
		return nil
	}
	if to == r.home {
		// Signatures are collected from the gate's present signers, so the vault goes first. Otherwise those who have left
		// could no longer publish what the vault still needs from them.
		vault, err := r.away.signers(ctx)
		if err != nil {
			return err
		}
		if differs(vault, next) {
			return nil
		}
	}
	epoch, err := to.number(ctx, nil, "signerEpoch")
	if err != nil {
		return err
	}
	epoch = new(big.Int).Add(epoch, big.NewInt(1))
	return r.serve(ctx, to, to.domain.SetSigners(epoch, next), "setSigners", epoch, next.Signers, next.Powers)
}
