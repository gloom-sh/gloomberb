import { t } from "../../../../i18n";
import { ProWall, SignInWall } from "../../../cloud-ui";
import { FLOW_PRO_NOTE } from "../../shared/options-pro-copy";
import { FLOW_LOCK } from "./lock-note";

/** Options flow is the one scanner with no delayed tier to fall back to, so a refusal is a call to action. */
export function ScannerDeniedState({ scanner, reason, placement, width, height }: {
  scanner: "flow" | "hilo";
  reason: string | null;
  placement: string;
  width: number;
  height: number;
}) {
  const flow = scanner === "flow";
  if (reason === "auth_required") {
    return <SignInWall placement={`${placement.replace(/-wall$/, "")}-signin`} width={width} height={height}
      action={flow ? "stream options flow with Gloom Cloud Pro" : "stream the market scanners"}
      hint={flow ? FLOW_PRO_NOTE : undefined} lock={flow ? FLOW_LOCK : undefined} />;
  }

  return (
    <ProWall
      placement={placement}
      width={width} height={height}
      title={flow ? "Options flow is part of Gloom Cloud Pro." : t("Real-time highs and lows require Gloom Cloud Pro.")}
      message={flow ? "Real-time sweeps, blocks and large premium prints across US options exchanges." : t("Track US stocks making new session highs and lows.")}
      lock={flow ? FLOW_LOCK : undefined}
    />
  );
}
