import React, { useEffect, useId, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { Camera, CameraOff, Upload, Keyboard, RefreshCw, Zap } from 'lucide-react';

interface QrCameraScannerProps {
  onScanSuccess: (decodedText: string) => void;
  disabled?: boolean;
}

export function QrCameraScanner({ onScanSuccess, disabled }: QrCameraScannerProps) {
  const readerId = useId().replace(/:/g, '_');
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [cameraState, setCameraState] = useState<'idle' | 'requesting' | 'active' | 'denied' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [manualText, setManualText] = useState('');
  const handledRef = useRef(false);

  const stopCamera = async () => {
    const inst = scannerRef.current;
    if (!inst) return;
    try {
      if (inst.isScanning) {
        await inst.stop();
      }
      inst.clear();
    } catch {
      // ignore stop cleanup error
    }
  };

  const startCamera = async () => {
    if (disabled) return;
    handledRef.current = false;
    setErrorMessage('');
    setCameraState('requesting');

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraState('error');
        setErrorMessage('Camera API is unavailable in this browser context (requires HTTPS or localhost).');
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      stream.getTracks().forEach((t) => t.stop());

      await stopCamera();
      const html5Qr = new Html5Qrcode(readerId);
      scannerRef.current = html5Qr;

      await html5Qr.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          if (handledRef.current) return;
          handledRef.current = true;
          void stopCamera();
          setCameraState('idle');
          onScanSuccess(decodedText);
        },
        () => {
          // frame without QR code
        }
      );

      setCameraState('active');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.toLowerCase().includes('permission') ||
        msg.toLowerCase().includes('denied') ||
        msg.toLowerCase().includes('notallowed')
      ) {
        setCameraState('denied');
        setErrorMessage('Camera permission was denied. Allow camera access in site settings and retry.');
      } else {
        setCameraState('error');
        setErrorMessage(`Unable to start camera scanner: ${msg}`);
      }
    }
  };

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, []);

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage('');
    try {
      await stopCamera();
      const html5Qr = new Html5Qrcode(readerId);
      const decoded = await html5Qr.scanFile(file, true);
      html5Qr.clear();
      onScanSuccess(decoded);
    } catch {
      setErrorMessage('Could not detect a valid QR code in that image file.');
    } finally {
      e.target.value = '';
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualText.trim()) return;
    onScanSuccess(manualText.trim());
  };

  return (
    <div className="space-y-4">
      {/* Reference 2 Crimson Viewfinder Frame */}
      <div className="relative rounded-3xl overflow-hidden bg-stone-900 border border-stone-700/70 min-h-[290px] flex flex-col items-center justify-center shadow-2xl">
        <div id={readerId} className="w-full" />

        {/* Crimson Corner Brackets */}
        <div className="pointer-events-none absolute inset-6">
          <span className="absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 border-rose-600 rounded-tl-xl" />
          <span className="absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 border-rose-600 rounded-tr-xl" />
          <span className="absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 border-rose-600 rounded-bl-xl" />
          <span className="absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 border-rose-600 rounded-br-xl" />
          {cameraState === 'active' && (
            <div className="absolute inset-x-2 top-1/2 h-0.5 bg-gradient-to-r from-transparent via-rose-500 to-transparent shadow-[0_0_12px_#e11d48] animate-pulse" />
          )}
        </div>

        {cameraState === 'idle' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-stone-950/85 text-white">
            <div className="w-16 h-16 rounded-2xl bg-rose-600/20 border border-rose-500/40 flex items-center justify-center mb-3">
              <Camera className="w-8 h-8 text-rose-500" />
            </div>
            <p className="font-bold text-base">Tap to Start Camera</p>
            <p className="text-xs text-stone-300 mt-1 max-w-[230px]">
              Align the table QR code inside the crimson frame to begin ordering.
            </p>
            <button
              type="button"
              onClick={() => void startCamera()}
              disabled={disabled}
              className="mt-4 px-6 py-2.5 rounded-full bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs flex items-center gap-2 shadow-lg transition cursor-pointer disabled:opacity-50"
            >
              <Zap className="w-3.5 h-3.5" />
              Scan Table QR
            </button>
          </div>
        )}

        {cameraState === 'requesting' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-stone-950/90 text-white">
            <RefreshCw className="w-8 h-8 text-rose-500 animate-spin mb-2" />
            <p className="text-sm font-medium">Requesting camera permission...</p>
          </div>
        )}

        {(cameraState === 'denied' || cameraState === 'error') && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-stone-950/90 text-white">
            <CameraOff className="w-9 h-9 text-rose-400 mb-2" />
            <p className="font-semibold text-sm text-rose-300">
              {cameraState === 'denied' ? 'Camera Permission Denied' : 'Camera Unavailable'}
            </p>
            <p className="text-xs text-stone-300 mt-1 max-w-xs">{errorMessage}</p>
            <button
              type="button"
              onClick={() => void startCamera()}
              className="mt-4 px-4 py-2 rounded-full bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry Camera
            </button>
          </div>
        )}
      </div>

      {errorMessage && cameraState === 'idle' && (
        <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-500/40 text-xs text-rose-200">
          {errorMessage}
        </div>
      )}

      <div className="flex items-center justify-center gap-2">
        {cameraState === 'active' && (
          <button
            type="button"
            onClick={() => {
              void stopCamera();
              setCameraState('idle');
            }}
            className="px-4 py-2 rounded-full bg-white/15 hover:bg-white/25 text-white text-xs font-semibold cursor-pointer"
          >
            Stop Camera
          </button>
        )}
        <button
          type="button"
          onClick={() => setFallbackOpen((v) => !v)}
          className="px-5 py-2 rounded-full bg-white/15 hover:bg-white/25 text-white/90 text-xs font-semibold backdrop-blur cursor-pointer"
        >
          Not Working?
        </button>
      </div>

      {fallbackOpen && (
        <div className="p-4 rounded-2xl bg-white/10 backdrop-blur border border-white/15 space-y-3 text-white">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex-1 py-2.5 px-3 rounded-xl bg-white text-stone-900 hover:bg-stone-100 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Scan QR Image File
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={(e) => void handleImageUpload(e)}
              className="hidden"
            />
          </div>

          <form onSubmit={handleManualSubmit} className="space-y-2">
            <label className="flex items-center gap-1.5 text-[11px] text-stone-200">
              <Keyboard className="w-3.5 h-3.5" />
              Or paste signed QR payload (from Manager QR Codes):
            </label>
            <textarea
              rows={2}
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
              placeholder='{"v":1,"restaurantId":1,"tableId":1,"qrToken":"...","signature":"..."}'
              className="w-full rounded-xl border border-white/20 bg-stone-950/70 p-2 text-xs font-mono text-white focus:outline-none focus:ring-2 focus:ring-rose-500"
            />
            <button
              type="submit"
              disabled={disabled || !manualText.trim()}
              className="w-full py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
            >
              Verify Table QR
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
