import { useContext, useEffect, useId, useRef, useState } from "react";
import { PaneStatusBody, usePaneFooter } from "../../../components";
import { PaneSurfaceContext, type RefusedReadProps } from "../../../components/ui/refused-read";
import { usePlanAccess } from "../../../api-client/plan-access";
import { logFailure } from "../../../utils/log-failure";
import { ProWall, SignInWall } from "../../cloud-ui";
import { chatController } from "./chat/controller";
import { researchWallFor } from "./research-walls";

/**
 * Whether the session is being asked about: the service refused an account that has Pro here, so either
 * the plan ended or the session was not read. The check settles which before anything is offered.
 */
function useRefusedSessionCheck(hasProAccess: boolean): boolean {
  const [checking, setChecking] = useState(hasProAccess);
  const started = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!hasProAccess || started.current) return;
    started.current = true;
    setChecking(true);
    // Its own failure is logged, and the read's failure is then said in words.
    void chatController.refreshSession({ afterRefusal: true })
      .catch(logFailure("cloud.refused-research", "Check the session after a refused read failed"))
      .finally(() => { if (mounted.current) setChecking(false); });
  }, [hasProAccess]);
  return checking;
}

/**
 * What a pane's body draws for a read the service keeps for Gloom Pro: the Pro card, or its signed-out
 * form, naming what the pane holds. An account that has Pro is never offered it: the failure is said
 * in words, with the pane's own way to ask again.
 */
export function RefusedResearch({ text, width, height, children }: RefusedReadProps) {
  const access = usePlanAccess();
  const wall = researchWallFor(useContext(PaneSurfaceContext));
  const checking = useRefusedSessionCheck(access.hasProAccess);
  // The body says why, so the footer does not repeat it.
  usePaneFooter(`refused-research:${useId()}`, () => ({ said: [text] }), [text]);
  if (checking) return <PaneStatusBody loading width={width} height={height} />;
  if (access.hasProAccess) return <>{children}</>;
  return access.signedIn
    ? <ProWall placement={wall.placement} title={wall.title} message={wall.message} lock={wall.lock} width={width} height={height} />
    : <SignInWall placement={wall.signInPlacement} action={wall.action} message={wall.message} lock={wall.lock} width={width} height={height} pro />;
}
