package app

import (
	"encoding/json"
	"time"

	sdkmath "cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	slashingtypes "github.com/cosmos/cosmos-sdk/x/slashing/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
	erc20types "github.com/cosmos/evm/x/erc20/types"
	feemarkettypes "github.com/cosmos/evm/x/feemarket/types"
	evmtypes "github.com/cosmos/evm/x/vm/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v11/modules/apps/transfer/types"

	"github.com/fliplabink/fliplab/chain/app/config"
)

// GenesisState of the blockchain, by module name.
type GenesisState map[string]json.RawMessage

const (
	unbondingTime = 21 * 24 * time.Hour
	votingPeriod  = 3 * 24 * time.Hour
	maxValidators = 100
	// About three hours of blocks at one a second. A validator must sign half of them.
	signedBlocksWindow = 10_000
)

// precompiles are the native functions contracts may call. The IBC ones stay off until a vote turns IBC on.
var precompiles = []string{
	"0x0000000000000000000000000000000000000100",
	evmtypes.Bech32PrecompileAddress,
	evmtypes.StakingPrecompileAddress,
	evmtypes.DistributionPrecompileAddress,
	evmtypes.BankPrecompileAddress,
	evmtypes.GovPrecompileAddress,
	evmtypes.SlashingPrecompileAddress,
}

func coins(whole int64) sdk.Coins {
	return sdk.NewCoins(sdk.NewCoin(config.BaseDenom, sdkmath.NewInt(whole).Mul(sdkmath.NewIntWithDecimal(1, 18))))
}

// ApplyGenesisDefaults sets this chain's own parameters on top of the modules' defaults.
func ApplyGenesisDefaults(cdc codec.JSONCodec, genesis GenesisState) GenesisState {
	bank := banktypes.DefaultGenesisState()
	bank.DenomMetadata = []banktypes.Metadata{{
		Description: "Native coin. Pays network fees, inference and stakes.",
		DenomUnits:  []*banktypes.DenomUnit{{Denom: config.BaseDenom}, {Denom: config.DisplayDenom, Exponent: 18}},
		Base:        config.BaseDenom, Display: config.DisplayDenom, Name: config.CoinName, Symbol: config.CoinSymbol,
	}}
	genesis[banktypes.ModuleName] = cdc.MustMarshalJSON(bank)

	staking := stakingtypes.DefaultGenesisState()
	staking.Params.BondDenom = config.BaseDenom
	staking.Params.UnbondingTime = unbondingTime
	staking.Params.MaxValidators = maxValidators
	staking.Params.MinCommissionRate = sdkmath.LegacyNewDecWithPrec(1, 2)
	staking.Params.KeyRotationFee.Denom = config.BaseDenom
	genesis[stakingtypes.ModuleName] = cdc.MustMarshalJSON(staking)

	slashing := slashingtypes.DefaultGenesisState()
	slashing.Params.SignedBlocksWindow = signedBlocksWindow
	genesis[slashingtypes.ModuleName] = cdc.MustMarshalJSON(slashing)

	gov := govv1.DefaultGenesisState()
	voting := votingPeriod
	expedited := votingPeriod / 3
	gov.Params.VotingPeriod, gov.Params.ExpeditedVotingPeriod = &voting, &expedited
	gov.Params.MinDeposit, gov.Params.ExpeditedMinDeposit = coins(10_000), coins(50_000)
	genesis[govtypes.ModuleName] = cdc.MustMarshalJSON(gov)

	evm := evmtypes.DefaultGenesisState()
	evm.Params.EvmDenom = config.BaseDenom
	evm.Params.ActiveStaticPrecompiles = precompiles
	evm.Preinstalls = evmtypes.DefaultPreinstalls
	genesis[evmtypes.ModuleName] = cdc.MustMarshalJSON(evm)

	erc20 := erc20types.DefaultGenesisState()
	erc20.Params.PermissionlessRegistration = false
	erc20.TokenPairs = []erc20types.TokenPair{{
		Erc20Address: config.NativeToken, Denom: config.BaseDenom, Enabled: true, ContractOwner: erc20types.OWNER_MODULE,
	}}
	erc20.NativePrecompiles = []string{config.NativeToken}
	genesis[erc20types.ModuleName] = cdc.MustMarshalJSON(erc20)

	fees := feemarkettypes.DefaultGenesisState()
	fees.Params.NoBaseFee = false
	fees.Params.MinGasPrice = sdkmath.LegacyMustNewDecFromStr(config.MinGasPrice)
	fees.Params.BaseFee = fees.Params.MinGasPrice
	genesis[feemarkettypes.ModuleName] = cdc.MustMarshalJSON(fees)

	transfer := ibctransfertypes.DefaultGenesisState()
	transfer.Params.SendEnabled, transfer.Params.ReceiveEnabled = false, false
	genesis[ibctransfertypes.ModuleName] = cdc.MustMarshalJSON(transfer)
	return genesis
}
