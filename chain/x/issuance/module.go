package issuance

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/grpc-ecosystem/grpc-gateway/runtime"

	"cosmossdk.io/core/appmodule"
	corestore "cosmossdk.io/core/store"
	sdkmath "cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
)

const (
	ModuleName = "issuance"
	StoreKey   = ModuleName
	EventType  = "issuance"
)

var (
	configKey = []byte{0x01}
	lastKey   = []byte{0x02}

	_ module.AppModule          = AppModule{}
	_ module.HasGenesis         = AppModule{}
	_ appmodule.HasBeginBlocker = AppModule{}
)

// Genesis is the module's whole configuration. With an empty daily rate nothing is ever created.
type Genesis struct {
	Denom string `json:"denom"`
	// DailyRate is the first daily amount in the smallest unit, as a decimal string.
	DailyRate string `json:"daily_rate"`
	// StartTime is the unix time at which the schedule starts.
	StartTime int64 `json:"start_time,string"`
	// ValidatorBps goes to the validators and the people who stake with them, through x/distribution.
	ValidatorBps int64 `json:"validator_bps,string"`
	// Reserve is the 0x address of the RewardReserve contract, which gets the rest.
	Reserve string `json:"reserve"`
	// LastTime is the time of the last block that created coins. Only an exported genesis has it.
	LastTime int64 `json:"last_time,string,omitempty"`
}

func (g Genesis) daily() (*big.Int, error) {
	if g.DailyRate == "" {
		return new(big.Int), nil
	}
	n, ok := new(big.Int).SetString(g.DailyRate, 10)
	if !ok || n.Sign() < 0 || n.BitLen() > 128 {
		return nil, fmt.Errorf("daily_rate %q is not an amount", g.DailyRate)
	}
	return n, nil
}

// Validate refuses a configuration that would halt the chain or lose coins.
func (g Genesis) Validate() error {
	n, err := g.daily()
	if err != nil || n.Sign() == 0 {
		return err
	}
	switch {
	case sdk.ValidateDenom(g.Denom) != nil:
		return errors.New("denom is not valid")
	case g.StartTime <= 0:
		return errors.New("start_time is missing")
	case g.ValidatorBps < 0 || g.ValidatorBps > bpsScale:
		return errors.New("validator_bps must be between 0 and 10000")
	case !common.IsHexAddress(g.Reserve) || common.HexToAddress(g.Reserve) == (common.Address{}):
		return errors.New("reserve is not an address")
	}
	return nil
}

// BankKeeper is the part of x/bank this module uses.
type BankKeeper interface {
	MintCoins(ctx context.Context, moduleName string, amt sdk.Coins) error
	SendCoinsFromModuleToAccount(ctx context.Context, senderModule string, recipientAddr sdk.AccAddress, amt sdk.Coins) error
	SendCoinsFromModuleToModule(ctx context.Context, senderModule, recipientModule string, amt sdk.Coins) error
}

type AppModule struct {
	store        corestore.KVStoreService
	bank         BankKeeper
	feeCollector string
}

func NewAppModule(store corestore.KVStoreService, bank BankKeeper, feeCollector string) AppModule {
	return AppModule{store: store, bank: bank, feeCollector: feeCollector}
}

func (AppModule) IsAppModule()                                                {}
func (AppModule) IsOnePerModuleType()                                         {}
func (AppModule) Name() string                                                { return ModuleName }
func (AppModule) ConsensusVersion() uint64                                    { return 1 }
func (AppModule) RegisterLegacyAminoCodec(*codec.LegacyAmino)                 {}
func (AppModule) RegisterInterfaces(codectypes.InterfaceRegistry)             {}
func (AppModule) RegisterGRPCGatewayRoutes(client.Context, *runtime.ServeMux) {}

func (AppModule) DefaultGenesis(codec.JSONCodec) json.RawMessage {
	return mustJSON(Genesis{})
}

func (AppModule) ValidateGenesis(_ codec.JSONCodec, _ client.TxEncodingConfig, raw json.RawMessage) error {
	var g Genesis
	if err := json.Unmarshal(raw, &g); err != nil {
		return fmt.Errorf("%s genesis: %w", ModuleName, err)
	}
	if err := g.Validate(); err != nil {
		return fmt.Errorf("%s genesis: %w", ModuleName, err)
	}
	return nil
}

func (m AppModule) InitGenesis(ctx sdk.Context, cdc codec.JSONCodec, raw json.RawMessage) {
	if err := m.ValidateGenesis(cdc, nil, raw); err != nil {
		panic(err)
	}
	var g Genesis
	if err := json.Unmarshal(raw, &g); err != nil {
		panic(err)
	}
	last := max(g.StartTime, g.LastTime)
	g.LastTime = 0
	store := m.store.OpenKVStore(ctx)
	if err := errors.Join(store.Set(configKey, mustJSON(g)), store.Set(lastKey, encodeTime(last))); err != nil {
		panic(err)
	}
}

func (m AppModule) ExportGenesis(ctx sdk.Context, _ codec.JSONCodec) json.RawMessage {
	g, last, err := m.load(ctx)
	if err != nil {
		panic(err)
	}
	g.LastTime = last
	return mustJSON(g)
}

func (m AppModule) load(ctx context.Context) (g Genesis, last int64, err error) {
	store := m.store.OpenKVStore(ctx)
	raw, err := store.Get(configKey)
	if err != nil || raw == nil {
		return g, 0, err
	}
	if err := json.Unmarshal(raw, &g); err != nil {
		return g, 0, err
	}
	at, err := store.Get(lastKey)
	if err != nil || len(at) != 8 {
		return g, 0, errors.Join(errors.New("issuance: last time is missing"), err)
	}
	return g, int64(binary.BigEndian.Uint64(at)), nil //nolint:gosec // written by encodeTime
}

// BeginBlock creates what became due since the block before and hands all of it out.
func (m AppModule) BeginBlock(goCtx context.Context) error {
	ctx := sdk.UnwrapSDKContext(goCtx)
	g, last, err := m.load(ctx)
	if err != nil {
		return err
	}
	daily, err := g.daily()
	if err != nil || daily.Sign() == 0 {
		return err
	}
	now := ctx.BlockTime().Unix()
	if now <= last {
		return nil
	}
	if err := m.store.OpenKVStore(ctx).Set(lastKey, encodeTime(now)); err != nil {
		return err
	}
	due := Due(daily, g.StartTime, last, now)
	if due.Sign() == 0 {
		return nil
	}
	toValidators, toReserve := Split(due, g.ValidatorBps)
	coins := func(n *big.Int) sdk.Coins { return sdk.NewCoins(sdk.NewCoin(g.Denom, sdkmath.NewIntFromBigInt(n))) }
	if err := m.bank.MintCoins(ctx, ModuleName, coins(due)); err != nil {
		return err
	}
	if toValidators.Sign() > 0 {
		if err := m.bank.SendCoinsFromModuleToModule(ctx, ModuleName, m.feeCollector, coins(toValidators)); err != nil {
			return err
		}
	}
	if toReserve.Sign() > 0 {
		to := sdk.AccAddress(common.HexToAddress(g.Reserve).Bytes())
		if err := m.bank.SendCoinsFromModuleToAccount(ctx, ModuleName, to, coins(toReserve)); err != nil {
			return err
		}
	}
	ctx.EventManager().EmitEvent(sdk.NewEvent(EventType,
		sdk.NewAttribute("validators", toValidators.String()),
		sdk.NewAttribute("reserve", toReserve.String()),
	))
	return nil
}

func encodeTime(t int64) []byte {
	return binary.BigEndian.AppendUint64(nil, uint64(t)) //nolint:gosec // unix time, not negative
}

func mustJSON(v any) []byte {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return raw
}
