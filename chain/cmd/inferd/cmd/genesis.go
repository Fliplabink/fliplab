package cmd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"sort"
	"strings"
	"time"

	ethereum "github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"
	"github.com/spf13/cobra"

	sdkmath "cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdkserver "github.com/cosmos/cosmos-sdk/server"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/cosmos/cosmos-sdk/x/genutil"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"
	evmtypes "github.com/cosmos/evm/x/vm/types"

	"github.com/fliplabink/fliplab/chain/app/config"
	"github.com/fliplabink/fliplab/chain/x/issuance"
)

const vaultABI = `[
{"name":"opened","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"bool"}]},
{"name":"token","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"address"}]},
{"name":"TOKENS_PER_COIN","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
{"name":"totalSupply","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
{"name":"decimals","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint8"}]},
{"name":"genesisCount","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
{"name":"genesisTotal","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
{"name":"dailyLimit","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
{"name":"minAmount","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
{"name":"proposedSigners","type":"function","stateMutability":"view","inputs":[],"outputs":[{"type":"address[]"},{"type":"uint256[]"}]},
{"name":"locks","type":"function","stateMutability":"view","inputs":[{"type":"uint256"},{"type":"uint256"}],"outputs":[{"type":"tuple[]","components":[{"name":"from","type":"address"},{"name":"to","type":"address"},{"name":"amount","type":"uint256"},{"name":"refunded","type":"bool"}]}]}
]`

const locksPerCall = 200

// swapFile is everything about the swap that the first block depends on. All of it is final once the vault has opened, so
// everyone who reads it gets the same file, whenever they do.
type swapFile struct {
	ChainID    string        `json:"chainId"`
	Vault      string        `json:"vault"`
	Token      string        `json:"token"`
	Supply     string        `json:"supply"` // in coins, like every other amount here
	Count      string        `json:"count"`
	Total      string        `json:"total"`
	DailyLimit string        `json:"dailyLimit"`
	MinAmount  string        `json:"minAmount"`
	Signers    []string      `json:"signers"`
	Powers     []string      `json:"powers"`
	Balances   []swapBalance `json:"balances"`
}

type swapBalance struct {
	Address string `json:"address"`
	Amount  string `json:"amount"`
}

type vaultLock struct {
	From     common.Address
	To       common.Address
	Amount   *big.Int
	Refunded bool
}

// swapBalances adds up the locks by receiver. A receiver that the chain keeps for itself cannot hold coins, so such a lock
// goes to the address that made it.
func swapBalances(locks []vaultLock, blocked map[string]bool) ([]swapBalance, *big.Int) {
	sums, total := map[common.Address]*big.Int{}, new(big.Int)
	for _, l := range locks {
		if l.Refunded {
			continue
		}
		to := l.To
		if blocked[sdk.AccAddress(to.Bytes()).String()] || to == common.HexToAddress(config.NativeToken) {
			to = l.From
		}
		if sums[to] == nil {
			sums[to] = new(big.Int)
		}
		sums[to].Add(sums[to], l.Amount)
		total.Add(total, l.Amount)
	}
	out := make([]swapBalance, 0, len(sums))
	for a, n := range sums {
		out = append(out, swapBalance{Address: a.Hex(), Amount: n.String()})
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Address) < strings.ToLower(out[j].Address) })
	return out, total
}

func fetchSwap(ctx context.Context, url string, vault common.Address, blockTag rpc.BlockNumber, supply *big.Int) (*swapFile, error) {
	client, err := ethclient.DialContext(ctx, url)
	if err != nil {
		return nil, err
	}
	defer client.Close()
	parsed, err := abi.JSON(strings.NewReader(vaultABI))
	if err != nil {
		return nil, err
	}
	head, err := client.HeaderByNumber(ctx, big.NewInt(blockTag.Int64()))
	if err != nil {
		return nil, fmt.Errorf("reading the final block: %w", err)
	}
	call := func(to common.Address, method string, args ...any) ([]any, error) {
		data, err := parsed.Pack(method, args...)
		if err != nil {
			return nil, err
		}
		raw, err := client.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, head.Number)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", method, err)
		}
		return parsed.Unpack(method, raw)
	}
	number := func(to common.Address, method string) (n *big.Int, err error) {
		out, err := call(to, method)
		if err != nil {
			return nil, err
		}
		return out[0].(*big.Int), nil
	}

	opened, err := call(vault, "opened")
	if err != nil {
		return nil, err
	}
	if !opened[0].(bool) {
		return nil, errors.New("the vault has not opened yet, so locks can still be taken back")
	}
	tokenOut, err := call(vault, "token")
	if err != nil {
		return nil, err
	}
	token := tokenOut[0].(common.Address)
	decimals, err := call(token, "decimals")
	if err != nil {
		return nil, err
	}
	if decimals[0].(uint8) != 18 {
		return nil, errors.New("the token must have 18 decimals")
	}
	live, errSupply := number(token, "totalSupply")
	rate, errRate := number(vault, "TOKENS_PER_COIN")
	count, errCount := number(vault, "genesisCount")
	total, errTotal := number(vault, "genesisTotal")
	limit, errLimit := number(vault, "dailyLimit")
	least, errLeast := number(vault, "minAmount")
	if err := errors.Join(errSupply, errRate, errCount, errTotal, errLimit, errLeast); err != nil {
		return nil, err
	}
	// Burns make the live supply fall, so the figure is given by hand and only checked here.
	if supply.Cmp(live) < 0 {
		return nil, fmt.Errorf("--supply is below the token's supply of %s", live)
	}
	if rate.Sign() == 0 {
		return nil, errors.New("the vault has no exchange rate")
	}
	coins, rest := new(big.Int).QuoRem(supply, rate, new(big.Int))
	if rest.Sign() != 0 {
		return nil, fmt.Errorf("the supply cannot be divided by %s", rate)
	}

	var locks []vaultLock
	for start := int64(0); start < count.Int64(); start += locksPerCall {
		out, err := call(vault, "locks", big.NewInt(start), big.NewInt(min(locksPerCall, count.Int64()-start)))
		if err != nil {
			return nil, err
		}
		locks = append(locks, *abi.ConvertType(out[0], new([]vaultLock)).(*[]vaultLock)...)
	}
	balances, sum := swapBalances(locks, config.BlockedAddresses())
	if int64(len(locks)) != count.Int64() || sum.Cmp(total) != 0 {
		return nil, fmt.Errorf("the locks add up to %s but the vault says %s", sum, total)
	}
	set, err := call(vault, "proposedSigners")
	if err != nil {
		return nil, err
	}
	id, err := client.ChainID(ctx)
	if err != nil {
		return nil, err
	}
	file := &swapFile{
		ChainID: id.String(), Vault: vault.Hex(), Token: token.Hex(), Supply: coins.String(), Count: count.String(),
		Total: total.String(), DailyLimit: limit.String(), MinAmount: least.String(), Balances: balances,
	}
	for i, a := range set[0].([]common.Address) {
		file.Signers = append(file.Signers, a.Hex())
		file.Powers = append(file.Powers, set[1].([]*big.Int)[i].String())
	}
	return file, nil
}

func fetchSwapCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "fetch-swap [file]",
		Short: "Read the final swap list from the vault on Robinhood Chain",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			url, _ := cmd.Flags().GetString("robinhood-rpc")
			vault, _ := cmd.Flags().GetString("vault")
			tag, _ := cmd.Flags().GetString("block")
			supplyText, _ := cmd.Flags().GetString("supply")
			if !common.IsHexAddress(vault) {
				return errors.New("--vault is not an address")
			}
			supply, ok := new(big.Int).SetString(supplyText, 10)
			if !ok {
				return errors.New("--supply is not an amount")
			}
			tags := map[string]rpc.BlockNumber{"finalized": rpc.FinalizedBlockNumber, "latest": rpc.LatestBlockNumber}
			number, ok := tags[tag]
			if !ok {
				return errors.New("--block must be finalized or latest")
			}
			file, err := fetchSwap(cmd.Context(), url, common.HexToAddress(vault), number, supply)
			if err != nil {
				return err
			}
			raw, err := json.MarshalIndent(file, "", "  ")
			if err != nil {
				return err
			}
			cmd.PrintErrf("%d receivers, %s in the first block\n", len(file.Balances), file.Total)
			return os.WriteFile(args[0], append(raw, '\n'), 0o644) //nolint:gosec // public data
		},
	}
	cmd.Flags().String("robinhood-rpc", "", "RPC address of Robinhood Chain")
	cmd.Flags().String("vault", "", "address of SwapVault")
	cmd.Flags().String("block", "finalized", "block to read: finalized, or latest on a local test chain")
	cmd.Flags().String("supply", "1000000000000000000000000000", "supply of the token on Robinhood Chain at its launch, in the smallest unit")
	return cmd
}

type contractsFile struct {
	ChainID   uint64            `json:"chainId"`
	Time      int64             `json:"time"`
	Contracts map[string]string `json:"contracts"`
}

type stateAccount struct {
	Code    string            `json:"code"`
	Storage map[string]string `json:"storage"`
}

func readJSON(path string, into any) error {
	raw, err := os.ReadFile(path) //nolint:gosec // given by the operator
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, into); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

func amount(text string) (sdkmath.Int, error) {
	n, ok := sdkmath.NewIntFromString(text)
	if !ok || n.IsNegative() {
		return n, fmt.Errorf("%q is not an amount", text)
	}
	return n, nil
}

// buildGenesis writes balances, contracts and the reward schedule into the modules' default genesis.
func buildGenesis(cdc codec.Codec, evmChainID uint64, state map[string]json.RawMessage, swap swapFile, list contractsFile, dump map[string]stateAccount, daily string, validatorBps int64) error {
	supply, err1 := amount(swap.Supply)
	total, err2 := amount(swap.Total)
	if err := errors.Join(err1, err2); err != nil {
		return err
	}
	if total.GT(supply) {
		return errors.New("more was locked than exists")
	}
	if list.ChainID != evmChainID {
		return fmt.Errorf("the contracts were made for chain %d, this is %d", list.ChainID, evmChainID)
	}

	balances := map[common.Address]sdkmath.Int{}
	sum := sdkmath.ZeroInt()
	for _, b := range swap.Balances {
		n, err := amount(b.Amount)
		if err != nil {
			return err
		}
		a := common.HexToAddress(b.Address)
		if _, double := balances[a]; double || !common.IsHexAddress(b.Address) {
			return fmt.Errorf("%s is not an address or appears twice", b.Address)
		}
		balances[a], sum = n, sum.Add(n)
	}
	if !sum.Equal(total) {
		return fmt.Errorf("the balances add up to %s, not to %s", sum, total)
	}

	byAddress := map[common.Address]stateAccount{}
	for a, s := range dump {
		byAddress[common.HexToAddress(a)] = s
	}
	names := make([]string, 0, len(list.Contracts))
	for name := range list.Contracts {
		names = append(names, name)
	}
	sort.Strings(names)
	var evmAccounts []evmtypes.GenesisAccount
	accounts := map[common.Address]bool{}
	for _, name := range names {
		a := common.HexToAddress(list.Contracts[name])
		if a == common.HexToAddress(config.NativeToken) {
			continue // part of the chain
		}
		s, ok := byAddress[a]
		if !ok || len(s.Code) <= 2 {
			return fmt.Errorf("%s has no code", name)
		}
		account := evmtypes.GenesisAccount{Address: a.Hex(), Code: strings.TrimPrefix(s.Code, "0x")}
		for k, v := range s.Storage {
			account.Storage = append(account.Storage, evmtypes.NewState(common.HexToHash(k), common.HexToHash(v)))
		}
		sort.Slice(account.Storage, func(i, j int) bool { return account.Storage[i].Key < account.Storage[j].Key })
		evmAccounts = append(evmAccounts, account)
		accounts[a] = true
	}
	gate, reserve := list.Contracts["NativeGate"], list.Contracts["RewardReserve"]
	if gate == "" || reserve == "" {
		return errors.New("NativeGate or RewardReserve is missing")
	}
	g := common.HexToAddress(gate)
	held, ok := balances[g]
	if !ok {
		held = sdkmath.ZeroInt()
	}
	balances[g] = held.Add(supply.Sub(total))

	for a := range balances {
		accounts[a] = true
	}
	order := make([]common.Address, 0, len(accounts))
	for a := range accounts {
		order = append(order, a)
	}
	sort.Slice(order, func(i, j int) bool { return order[i].Cmp(order[j]) < 0 })

	auth := authtypes.GetGenesisStateFromAppState(cdc, state)
	bank := banktypes.GetGenesisStateFromAppState(cdc, state)
	genesisAccounts := make(authtypes.GenesisAccounts, 0, len(order))
	bank.Balances, bank.Supply = nil, sdk.NewCoins(sdk.NewCoin(config.BaseDenom, supply))
	for i, a := range order {
		at := sdk.AccAddress(a.Bytes())
		genesisAccounts = append(genesisAccounts, authtypes.NewBaseAccount(at, nil, uint64(i), 0)) //nolint:gosec // an index
		if n, ok := balances[a]; ok && n.IsPositive() {
			bank.Balances = append(bank.Balances, banktypes.Balance{Address: at.String(), Coins: sdk.NewCoins(sdk.NewCoin(config.BaseDenom, n))})
		}
	}
	packed, err := authtypes.PackAccounts(genesisAccounts)
	if err != nil {
		return err
	}
	auth.Accounts = packed
	state[authtypes.ModuleName] = cdc.MustMarshalJSON(&auth)
	state[banktypes.ModuleName] = cdc.MustMarshalJSON(bank)

	var evm evmtypes.GenesisState
	cdc.MustUnmarshalJSON(state[evmtypes.ModuleName], &evm)
	evm.Accounts = evmAccounts
	state[evmtypes.ModuleName] = cdc.MustMarshalJSON(&evm)

	rewards := issuance.Genesis{Denom: config.BaseDenom, DailyRate: daily, StartTime: list.Time, ValidatorBps: validatorBps, Reserve: reserve}
	if err := rewards.Validate(); err != nil {
		return err
	}
	state[issuance.ModuleName], err = json.Marshal(rewards)
	return err
}

func buildGenesisCmd(cdc codec.Codec) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "build [swap file] [contracts file]",
		Short: "Write swapped balances, contracts and the reward schedule into genesis.json",
		Long:  "Takes the files of `fetch-swap` and script/Genesis.s.sol. The same files always give the same genesis.",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			var swap swapFile
			var list contractsFile
			dump := map[string]stateAccount{}
			if err := errors.Join(readJSON(args[0], &swap), readJSON(args[1], &list), readJSON(args[1]+".state", &dump)); err != nil {
				return err
			}
			daily, _ := cmd.Flags().GetString("daily-rewards")
			bps, _ := cmd.Flags().GetInt64("validator-bps")
			path := sdkserver.GetServerContextFromCmd(cmd).Config.GenesisFile()
			state, doc, err := genutiltypes.GenesisStateFromGenFile(path)
			if err != nil {
				return err
			}
			evmChainID, err := config.EVMChainID(doc.ChainID)
			if err != nil {
				return err
			}
			if err := buildGenesis(cdc, evmChainID, state, swap, list, dump, daily, bps); err != nil {
				return err
			}
			if doc.AppState, err = json.MarshalIndent(state, "", " "); err != nil {
				return err
			}
			doc.GenesisTime = time.Unix(list.Time, 0).UTC()
			return genutil.ExportGenesisFile(doc, path)
		},
	}
	cmd.Flags().String("daily-rewards", "10000000000000000000000", "coins created per day in the first two years, in the smallest unit; 0 for none")
	cmd.Flags().Int64("validator-bps", 1000, "part of the rewards for block validators and their delegators, in 1/10000")
	return cmd
}
