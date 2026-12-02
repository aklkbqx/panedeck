import { useMemo, type MutableRefObject } from "react";
import type { DemoRemoteCanvasEngine } from "../lib/remote/demo-remote-canvas";
import type { TouchWirePoint } from "../lib/remote/remote-input-encoder";
import type { RemoteWebRtcClient } from "../lib/remote/remote-webrtc-client";

function createPointerInputHandlers(
  clientRef: MutableRefObject<RemoteWebRtcClient | null>,
  demoEngineRef: MutableRefObject<DemoRemoteCanvasEngine | null>,
  lastActivityTsRef: MutableRefObject<number>
) {
  return {
    sendMouseRel: (dx: number, dy: number, flags = 0) => {
      lastActivityTsRef.current = Date.now();
      if (demoEngineRef.current) demoEngineRef.current.applyMouseRel(dx, dy);
      else clientRef.current?.sendMouseRel(dx, dy, flags);
    },
    sendMouseAbs: (xNorm: number, yNorm: number, displayId = 0, flags = 0) => {
      lastActivityTsRef.current = Date.now();
      if (demoEngineRef.current) demoEngineRef.current.applyMouseAbs(xNorm, yNorm);
      else clientRef.current?.sendMouseAbs(xNorm, yNorm, displayId, flags);
    },
    sendWheel: (dx: number, dy: number, flags = 0) => {
      lastActivityTsRef.current = Date.now();
      if (demoEngineRef.current) demoEngineRef.current.applyWheel(dx, dy);
      else clientRef.current?.sendWheel(dx, dy, flags);
    },
    sendTouch: (points: TouchWirePoint[]) => {
      lastActivityTsRef.current = Date.now();
      clientRef.current?.sendTouch(points);
    },
    sendMouseBtn: (btn: number, down: boolean, mods = 0) => {
      lastActivityTsRef.current = Date.now();
      if (demoEngineRef.current) demoEngineRef.current.applyMouseBtn(btn, down);
      else clientRef.current?.sendMouseBtn(btn, down, mods);
    },
  };
}

/**
 * Stable low-level media/input transport callbacks shared by RemoteStage and RemoteTouchpadSurface.
 * Routes seamlessly between live WebRTC/WSS client and Browser Demo canvas engine.
 */
export function useRemoteInputBindings(
  clientRef: MutableRefObject<RemoteWebRtcClient | null>,
  demoEngineRef: MutableRefObject<DemoRemoteCanvasEngine | null>,
  lastActivityTsRef: MutableRefObject<number>
) {
  return useMemo(
    () => ({
      attachVideoElement: (el: HTMLVideoElement | null) => clientRef.current?.attachVideoElement(el),
      attachCanvasElement: (el: HTMLCanvasElement | null) => {
        if (demoEngineRef.current) demoEngineRef.current.attachCanvas(el);
        else clientRef.current?.attachCanvasElement(el);
      },
      ...createPointerInputHandlers(clientRef, demoEngineRef, lastActivityTsRef),
      sendKey: (hidCode: number, down: boolean, repeat = false, mods = 0) => {
        lastActivityTsRef.current = Date.now();
        if (demoEngineRef.current) demoEngineRef.current.applyKey(hidCode, down);
        else clientRef.current?.sendKey(hidCode, down, repeat, mods);
      },
      sendTextUtf8: (text: string) => {
        lastActivityTsRef.current = Date.now();
        if (demoEngineRef.current) demoEngineRef.current.applyText(text);
        else clientRef.current?.sendTextUtf8(text);
      },
      sendCombo: (hidCodes: number[]) => {
        lastActivityTsRef.current = Date.now();
        if (demoEngineRef.current) demoEngineRef.current.applyCombo(hidCodes);
        else clientRef.current?.sendCombo(hidCodes);
      },
      sendReleaseAll: () => clientRef.current?.sendReleaseAll(),
      sendResizeDisplay: (req: {
        width: number;
        height: number;
        dpr: number;
        refreshHz: number;
        mode: "virtual-fit" | "native";
      }) => {
        if (demoEngineRef.current) demoEngineRef.current.resize(req.width, req.height, req.mode);
        else clientRef.current?.sendResizeDisplay(req);
      },
      sendClipboardSet: (text: string): boolean => {
        lastActivityTsRef.current = Date.now();
        if (demoEngineRef.current) {
          demoEngineRef.current.setClipboard(text);
          return true;
        }
        return clientRef.current?.sendClipboardSet(text) ?? false;
      },
      requestClipboardGet: async (): Promise<string | null> => {
        lastActivityTsRef.current = Date.now();
        if (demoEngineRef.current) return demoEngineRef.current.getClipboard();
        return (await clientRef.current?.requestClipboardGet()) ?? null;
      },
      forceWssFallback: () => clientRef.current?.forceWssFallback(),
      sendActivityKeepalive: () => clientRef.current?.sendActivityKeepalive(),
      setWssLoupeHandler: (fn: ((bitmap: ImageBitmap) => void) | null) =>
        clientRef.current?.setLoupeBitmapHandler(fn),
      requestWssLoupeSample: (normX: number, normY: number, zoom: number) =>
        clientRef.current?.requestLoupeSample(normX, normY, zoom),
      getDemoCursorNorm: () => demoEngineRef.current?.getCursorNorm() ?? null,
    }),
    [clientRef, demoEngineRef, lastActivityTsRef]
  );
}
