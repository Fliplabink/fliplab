package cmd

import (
	"crypto/ecdsa"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/rpc"
	"github.com/spf13/cobra"

	"cosmossdk.io/log/v2"

	"github.com/fliplabink/fliplab/chain/bridge"
)

func bridgeCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "bridge",
		Short: "Sign transfers between Robinhood Chain and this chain, next to a validator",
		Long: `Watches both ends of the bridge and signs what it has seen itself. Run it next to your own node.
The key belongs to the bridge only: set it with setBridgeKey on the gate and keep the operator key offline.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			f := cmd.Flags()
			vault, _ := f.GetString("vault")
			gate, _ := f.GetString("gate")
			if !common.IsHexAddress(vault) || !common.IsHexAddress(gate) {
				return errors.New("--vault and --gate must be addresses")
			}
			path, _ := f.GetString("key-file")
			key, err := readKey(path)
			if err != nil {
				return err
			}
			cfg := bridge.Config{Vault: common.HexToAddress(vault), Gate: common.HexToAddress(gate), Key: key, AwayBlock: rpc.FinalizedBlockNumber, Log: log.NewLogger(cmd.OutOrStdout())}
			cfg.Home, _ = f.GetString("node-rpc")
			cfg.Away, _ = f.GetStringSlice("robinhood-rpc")
			cfg.Deliver, _ = f.GetBool("deliver")
			cfg.SetEvery, _ = f.GetUint64("signers-every")
			cfg.Interval, _ = f.GetDuration("interval")
			if latest, _ := f.GetBool("unsafe-latest"); latest {
				cfg.AwayBlock = rpc.LatestBlockNumber
			}
			ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			relay, err := bridge.New(ctx, cfg)
			if err != nil {
				return err
			}
			return relay.Run(ctx)
		},
	}
	cmd.Flags().String("node-rpc", "http://127.0.0.1:8545", "JSON-RPC address of your own node")
	cmd.Flags().StringSlice("robinhood-rpc", nil, "RPC address of Robinhood Chain; give several from different operators, all must agree")
	cmd.Flags().String("vault", "", "address of SwapVault on Robinhood Chain")
	cmd.Flags().String("gate", "", "address of NativeGate on this chain")
	cmd.Flags().String("key-file", "", "file with the bridge key, readable only by you")
	cmd.Flags().Bool("deliver", false, "also send finished transfers and pay their network fees on both chains")
	cmd.Flags().Uint64("signers-every", 3600, "blocks between two looks at the validators; must be the same for all")
	cmd.Flags().Duration("interval", 5*time.Second, "pause between two rounds")
	cmd.Flags().Bool("unsafe-latest", false, "do not wait until a block of Robinhood Chain is final; only for local test chains")
	cmd.AddCommand(newKeyCmd(), nameKeyCmd())
	return cmd
}

// readKey reads a private key in hex from a file that only its owner may read.
func readKey(path string) (*ecdsa.PrivateKey, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("the key file can be read by others; set its mode to 600")
	}
	raw, err := os.ReadFile(path) //nolint:gosec // given by the operator
	if err != nil {
		return nil, err
	}
	key, err := crypto.HexToECDSA(strings.TrimPrefix(strings.TrimSpace(string(raw)), "0x"))
	if err != nil {
		return nil, errors.New("the key file does not hold a private key in hex")
	}
	return key, nil
}

func newKeyCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "new-key [file]",
		Short: "Make a bridge key, write it to a new file and print its address",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			key, err := crypto.GenerateKey()
			if err != nil {
				return err
			}
			// Never over an existing file: it could be a key in use.
			f, err := os.OpenFile(args[0], os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return err
			}
			_, err = f.WriteString(hex.EncodeToString(crypto.FromECDSA(key)) + "\n")
			if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
				return err
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), crypto.PubkeyToAddress(key.PublicKey).Hex())
			return err
		},
	}
}

func nameKeyCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "name-key [address of the bridge key]",
		Short: "Tell the gate which key signs for this validator",
		Long: `Sends setBridgeKey from the operator key, whose private key in hex is read from standard input so that it is never in a file or a process list:
  inferd keys unsafe-export-eth-key <name> | inferd bridge name-key <address> --gate <gate>
Do it soon after joining. Until then the bridge expects signatures from the operator key itself.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			gate, _ := cmd.Flags().GetString("gate")
			node, _ := cmd.Flags().GetString("node-rpc")
			if !common.IsHexAddress(gate) || !common.IsHexAddress(args[0]) {
				return errors.New("the key and --gate must be addresses")
			}
			raw, err := io.ReadAll(io.LimitReader(cmd.InOrStdin(), 200))
			if err != nil {
				return err
			}
			operator, err := crypto.HexToECDSA(strings.TrimPrefix(strings.TrimSpace(string(raw)), "0x"))
			if err != nil {
				return errors.New("standard input does not hold a private key in hex")
			}
			return bridge.NameKey(cmd.Context(), node, common.HexToAddress(gate), operator, common.HexToAddress(args[0]))
		},
	}
	cmd.Flags().String("node-rpc", "http://127.0.0.1:8545", "JSON-RPC address of your own node")
	cmd.Flags().String("gate", "", "address of NativeGate on this chain")
	return cmd
}
