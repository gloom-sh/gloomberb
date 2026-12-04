import { composeBuiltinPlugin } from "../plugin-module";
import { tickerResearchModule } from "./shared";
import { bondCalculatorModule } from "../credit/bond-calculator";
import { creditPluginMeta } from "../builtin-plugin-meta";
import { cdsModule } from "../credit/cds";
import { creditBoardsModule } from "../credit/credit-boards";
import { creditConditionsModule } from "../credit/credit-conditions";
import { creditDocumentsModule } from "../credit/credit-documents";
import { debtMaturitiesModule } from "../credit/debt-maturities";
import { fixedIncomeModule } from "../credit/fixed-income";
import { FIXED_INCOME_HOSTS } from "../credit/fixed-income/model";
import { primaryDealersModule } from "../credit/primary-dealers";
import { traceBondsModule } from "../credit/trace-bonds";
import { treasuryAuctionsModule } from "../credit/treasury-auctions";
import { treasuryDailyModule } from "../credit/treasury-daily";

export const creditPlugin = composeBuiltinPlugin({
  ...creditPluginMeta,
  modules: [
    fixedIncomeModule,
    cdsModule,
    creditBoardsModule,
    creditConditionsModule,
    treasuryAuctionsModule,
    bondCalculatorModule,
    traceBondsModule,
    treasuryDailyModule,
    primaryDealersModule,
    tickerResearchModule(creditDocumentsModule),
    tickerResearchModule(debtMaturitiesModule),
  ],
});
creditPlugin.hosts = [...FIXED_INCOME_HOSTS];
