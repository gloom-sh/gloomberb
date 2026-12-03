import { useCallback, useEffect, useState } from "react";
import { apiClient, type PaidCloudPlan } from "../../api-client";
import type { AppConfig, OnboardingProgress, OnboardingStage } from "../../types/config";
import { useAppActive } from "../../state/app/activity";
import { chatController } from "../../plugins/builtin/cloud/chat/controller";
import type { CloudBillingInterval } from "../../account/billing";
import { loadUpgradeOffer, plusOffered, type UpgradeOffer } from "../../account/upgrade-dialog";
import { useCloudUpgradeAction } from "../../plugins/builtin/shared/cloud-upgrade";
import { usePlanAccess } from "../../api-client/plan-access";
import { logFailure } from "../../utils/log-failure";

export function useOnboardingUpgrade({
  stage, progress, saveProgressInBackground, persistProgress,
}: {
  stage: OnboardingStage;
  progress: OnboardingProgress;
  saveProgressInBackground: (patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">, baseConfig?: AppConfig | undefined) => void;
  persistProgress: (patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">, baseConfig?: AppConfig | undefined) => Promise<AppConfig>;
}) {
  const [offer, setOffer] = useState<UpgradeOffer | null>(null);
  const pricing = offer?.pricing ?? null;
  const [billingInterval, setBillingInterval] = useState<CloudBillingInterval>("month");
  // Setup names no function, so the step opens on Plus, the cheaper plan, with Pro beside it.
  const [chosenPlan, setPlan] = useState<PaidCloudPlan>("plus");
  const bothPlans = plusOffered(offer);
  const plan: PaidCloudPlan = bothPlans ? chosenPlan : "pro";

  const appActive = useAppActive();
  const planAccess = usePlanAccess();
  // The placement keeps its id from when the step sold Pro alone, so its counts stay one series.
  const openUpgrade = useCloudUpgradeAction("onboarding-pro");
  // The price and whether this account still has its trial, asked again for
  // whichever account reaches the step.
  const accountId = planAccess.signedIn ? apiClient.getCurrentUser()?.id ?? null : null;
  useEffect(() => {
    if (stage !== "upgrade") return;
    let live = true;
    // A failed request answers an offer without prices; anything else is logged.
    loadUpgradeOffer().then((loaded) => {
      if (live) setOffer(loaded);
    }, logFailure("onboarding.upgrade", "Loading the upgrade offer failed"));
    return () => {
      live = false;
    };
  }, [accountId, stage]);
  useEffect(() => {
    if (stage !== "upgrade" || !progress.checkoutOpenedAt || !appActive) return;
    void apiClient.getSession()
      .then(() => chatController.refreshSession())
      .catch(logFailure("onboarding.upgrade", "Refresh session after checkout failed"));
  }, [appActive, progress.checkoutOpenedAt, stage]);

  useEffect(() => {
    if (stage === "upgrade" && planAccess.hasLiveAccess) {
      saveProgressInBackground({ stage: "ready", accountStatus: "signed-in" });
    }
  }, [planAccess.hasLiveAccess, saveProgressInBackground, stage]);

  const startUpgrade = useCallback(() => {
    void openUpgrade({
      plan,
      interval: billingInterval,
      sheet: false,
      // Stamped once per checkout that opens, not per keypress: the repeats
      // of a held Enter are ignored.
      onOpening: () => {
        void persistProgress({
          stage: "upgrade",
          accountStatus: progress.accountStatus,
          checkoutOpenedAt: new Date().toISOString(),
        }).catch(logFailure("onboarding.upgrade", "Save checkout progress failed"));
      },
    });
  }, [billingInterval, openUpgrade, persistProgress, plan, progress.accountStatus]);

  const primaryUpgradeAction = useCallback(() => {
    if (planAccess.hasLiveAccess) {
      saveProgressInBackground({ stage: "ready", accountStatus: "signed-in" });
      return;
    }
    startUpgrade();
  }, [planAccess.hasLiveAccess, saveProgressInBackground, startUpgrade]);

  const continueFree = useCallback(() => {
    saveProgressInBackground({ stage: "ready", accountStatus: progress.accountStatus });
  }, [progress.accountStatus, saveProgressInBackground]);

  return {
    offer, pricing, plan, setPlan, bothPlans, billingInterval, setBillingInterval, planAccess, primaryUpgradeAction, continueFree,
  };
}
