package app

import (
	"context"

	"github.com/cosmos/cosmos-sdk/types/module"
	upgradetypes "github.com/cosmos/cosmos-sdk/x/upgrade/types"
)

// upgrades lists the names of software upgrades this binary can carry out. A vote names the upgrade and the height; the
// binary that has the name continues from there, every other one stops.
var upgrades []string

func (app *App) RegisterUpgradeHandlers() {
	for _, name := range upgrades {
		app.UpgradeKeeper.SetUpgradeHandler(name, func(ctx context.Context, _ upgradetypes.Plan, from module.VersionMap) (module.VersionMap, error) {
			return app.ModuleManager.RunMigrations(ctx, app.configurator, from)
		})
	}
}
