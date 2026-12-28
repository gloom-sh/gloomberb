/** @jsxImportSource react */
import type { CSSProperties } from "react";
import type { UiHost } from "../../ui/host";
import { WEB_CELL_HEIGHT, WEB_CELL_WIDTH } from "../../theme/font-scale";
import { detectPlatform } from "../../utils/platform";
import { WebDataTable } from "./data-table";
import { WebWindowedList } from "./windowed-list";
import {
  WebButton,
  WebCheckbox,
  WebDialogFrame,
  WebListView,
  WebMessageComposer,
  WebPageStackView,
  WebSegmentedControl,
  WebTextField,
} from "./desktop/controls";
import { WebAudioPlayer } from "./desktop/audio-player";
import { WebDialogActions, WebKeyHint, WebKeyHintsLine } from "./desktop/dialog-actions";
import { WebPopover } from "./desktop/popover";
import { TickerHoverCards } from "./ticker-hover-card";
import { WebQueryBar } from "./desktop/query-bar";
import { WebMenu } from "./desktop/menu";
import { WebIcon, WebIconButton } from "./desktop/icons";
import { WebSelectField } from "./desktop/select-field";
import { WebBox } from "./host/box";
import { WebChartSurface } from "./host/chart-surface";
import { WebSurface3D } from "./host/surface-3d";
import { WebInput, WebTextarea } from "./host/input";
import { WebImageSurface } from "./host/image-surface";
import { WebMediaSurface } from "./host/media-surface";
import { WebScrollBox } from "./host/scroll-box";
import { cleanDomProps } from "./host/style";
import { WebAsciiText, WebSpan, WebStrong, WebText, WebUnderline } from "./host/text";
import { WebTabs } from "./host/tabs";

/** Windows-style caption buttons everywhere except macOS and Linux. */
function usesWindowsWindowControls(desktopPlatform?: string): boolean {
  const platform = detectPlatform(desktopPlatform);
  return platform !== "darwin" && platform !== "linux";
}

export function createDomUiHost(
  desktopPlatform?: string,
  options: {
    nativeContextMenu?: boolean;
    titleBarOverlay?: boolean;
    nativePaneChrome?: boolean;
    nativeWindowChrome?: boolean;
    publicSharing?: boolean;
  } = {},
): UiHost {
  const usesWindowsControls = options.titleBarOverlay !== false
    && options.nativeWindowChrome !== false
    && usesWindowsWindowControls(desktopPlatform);
  return {
    kind: "desktop-web",
    capabilities: {
      nativePaneChrome: options.nativePaneChrome ?? true,
      titleBarOverlay: options.titleBarOverlay ?? true,
      nativeWindowChrome: options.nativeWindowChrome ?? true,
      publicSharing: options.publicSharing ?? false,
      precisePointer: true,
      fractionalViewport: true,
      // Live: the grid resizes with the configured font size (theme/font-scale),
      // and pixel measurements derived from cells must follow it.
      get cellWidthPx() { return WEB_CELL_WIDTH; },
      get cellHeightPx() { return WEB_CELL_HEIGHT; },
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      canvasCharts: true,
      nativeContextMenu: options.nativeContextMenu ?? false,
      windowControls: usesWindowsControls ? "windows" : undefined,
    },
    Box: WebBox,
    Text: WebText,
    Span: WebSpan,
    Strong: WebStrong,
    Underline: WebUnderline,
    ScrollBox: WebScrollBox,
    Input: WebInput,
    Textarea: WebTextarea,
    Button: WebButton,
    Checkbox: WebCheckbox,
    Popover: WebPopover,
    TickerHoverCards,
    QueryBar: WebQueryBar,
    Menu: WebMenu,
    Icon: WebIcon,
    IconButton: WebIconButton,
    SelectField: WebSelectField,
    TextField: WebTextField,
    MessageComposer: WebMessageComposer,
    ListView: WebListView,
    SegmentedControl: WebSegmentedControl,
    DialogFrame: WebDialogFrame,
    DialogActions: WebDialogActions,
    KeyHint: WebKeyHint,
    KeyHints: WebKeyHintsLine,
    PageStackView: WebPageStackView,
    DataTable: WebDataTable,
    WindowedList: WebWindowedList,
    Tabs: WebTabs,
    ChartSurface: WebChartSurface,
    Surface3D: WebSurface3D,
    ImageSurface: WebImageSurface,
    MediaSurface: WebMediaSurface,
    AudioPlayer: WebAudioPlayer,
    SpinnerMark: ({ color, ...props }) => (
      <span
        {...cleanDomProps(props)}
        aria-hidden="true"
        // A ring turning about its own centre, centred on the first line of the words beside it.
        style={{
          color,
          display: "inline-block",
          boxSizing: "border-box",
          flexShrink: 0,
          width: 10,
          height: 10,
          translate: "0 calc((1lh - 10px) / 2)",
          border: "1.5px solid currentColor",
          borderTopColor: "transparent",
          borderRadius: "var(--gloom-radius-full)",
          animation: "gloom-spin 0.8s linear infinite",
          ...(props.style as CSSProperties | undefined),
        }}
      />
    ),
    AsciiText: (props) => <WebAsciiText {...props} desktopPlatform={desktopPlatform} />,
  };
}
