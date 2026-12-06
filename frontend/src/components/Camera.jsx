import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  AlertCircle,
  Camera as CameraIcon,
  Check,
  Flashlight,
  RotateCcw,
  Sun,
} from 'lucide-react';
import { Modal, Notice, Spinner } from './ui';
import {
  bestCameraFrame, changePolarity, checkLiveFrame, finishImpression, fromCloseUp,
} from '../lib/fingerprintCapture.js';

const hints = {
  align: 'Centre the finger pad inside the oval and hold still.',
  framing: 'Place the thumb against a plain background so its edges are visible.',
  closeUp: 'Ridges visible in this close-up. Move back a little for the whole pad.',
  ready: 'Ridge lines are visible. Hold still and take the photo.',
  limited: 'Some ridge lines are visible. Tap to capture and review.',
  partial: 'Only a small patch has visible lines. Centre the pad, keep it flat and hold still.',
  resolution: 'This frame has too few pixels. Take a close-up with the phone camera below.',
  dark: 'The centre is too dark to see lines. Add soft light from one side.',
  glare: 'The centre is washed out. Tilt the light or the thumb until fine lines are visible.',
  detail: 'Hold still and tap to capture. You can inspect the photo afterwards.',
};

function waitForVideoMetadata(videoElement, timeoutMs = 8000) {
  if (videoElement?.videoWidth && videoElement?.videoHeight) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      videoElement.removeEventListener('loadedmetadata', onLoaded);
      videoElement.removeEventListener('error', onError);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('The camera preview could not be loaded. Please close other camera apps and try again.'));
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('The camera preview is taking too long. Please close other camera apps and try again.'));
    }, timeoutMs);
    videoElement.addEventListener('loadedmetadata', onLoaded, { once: true });
    videoElement.addEventListener('error', onError, { once: true });
  });
}

function getCameraErrorMessage(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
    return 'Camera permission is blocked. Allow camera access for this website in your browser settings, then reopen the thumb camera.';
  }
  if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') {
    return 'No camera was found on this device.';
  }
  if (error?.name === 'NotReadableError' || error?.name === 'TrackStartError') {
    return 'The camera is being used by another app. Close other camera apps and try again.';
  }
  return error?.message || 'Camera unavailable. Allow camera access and try again.';
}

export function Camera({ kind, onCapture, onClose }) {
  const video = useRef(null);
  const oval = useRef(null);
  const nativeInput = useRef(null);
  const stream = useRef(null);
  const capturing = useRef(false);
  const review = useRef(null);
  const mounted = useRef(false);
  const operation = useRef(0);
  const previewUrl = useRef('');

  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [blob, setBlob] = useState(null);
  const [url, setUrl] = useState('');
  const [status, setStatus] = useState('Opening camera...');
  const [torch, setTorch] = useState(false);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [inverted, setInverted] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [liveHint, setLiveHint] = useState('align');
  const [retryReason, setRetryReason] = useState('');
  const [lightingHint, setLightingHint] = useState('');
  const [live, setLive] = useState(true);
  const [cameraCycle, setCameraCycle] = useState(0);
  const isThumb = kind !== 'photo';

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current++;
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
  }, []);

  useEffect(() => {
    if (!live) return;
    let cameraStream;
    let cancelled = false;

    async function startCamera() {
      setReady(false);
      setError('');
      setStatus('Opening camera...');
      setTorch(false);
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('Camera access requires HTTPS or localhost.');
        }

        try {
          cameraStream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: isThumb ? 3840 : 1920 },
              height: { ideal: isThumb ? 2160 : 1080 },
              frameRate: { ideal: 30, max: 30 },
            },
            audio: false,
          });
        } catch (preferredError) {
          if (
            preferredError?.name === 'NotAllowedError' ||
            preferredError?.name === 'SecurityError'
          ) {
            throw preferredError;
          }
          try {
            cameraStream = await navigator.mediaDevices.getUserMedia({
              video: { facingMode: { ideal: 'environment' } },
              audio: false,
            });
          } catch (fallbackError) {
            if (
              fallbackError?.name === 'NotAllowedError' ||
              fallbackError?.name === 'SecurityError'
            ) {
              throw fallbackError;
            }
            cameraStream = await navigator.mediaDevices.getUserMedia({
              video: true,
              audio: false,
            });
          }
        }

        if (cancelled) {
          cameraStream.getTracks().forEach((track) => track.stop());
          return;
        }

        stream.current = cameraStream;
        const track = cameraStream.getVideoTracks()[0];
        const capabilities = track?.getCapabilities?.();
        setTorchAvailable(Boolean(capabilities?.torch));

        const enhancements = [];
        if (capabilities?.focusMode?.includes?.('continuous')) {
          enhancements.push({ focusMode: 'continuous' });
        }
        if (capabilities?.exposureMode?.includes?.('continuous')) {
          enhancements.push({ exposureMode: 'continuous' });
        }
        if (capabilities?.whiteBalanceMode?.includes?.('continuous')) {
          enhancements.push({ whiteBalanceMode: 'continuous' });
        }
        if (!isThumb && capabilities?.zoom?.max > 1) {
          enhancements.push({
            zoom: Math.min(capabilities.zoom.max, Math.max(capabilities.zoom.min || 1, 1.15)),
          });
        }
        if (enhancements.length) {
          await track.applyConstraints({ advanced: enhancements }).catch(() => {});
        }

        if (cancelled) return;
        const element = video.current;
        if (!element) throw new Error('Camera preview could not be started.');
        element.srcObject = cameraStream;
        await element.play();
        if (cancelled) return;
        await waitForVideoMetadata(element);

        if (!cancelled) {
          setReady(true);
          setStatus(isThumb ? 'Camera ready. Centre the print in the oval.' : 'Camera ready.');
        }
      } catch (cameraError) {
        cameraStream?.getTracks().forEach((track) => track.stop());
        if (stream.current === cameraStream) stream.current = null;
        if (!cancelled) {
          setReady(false);
          setError(getCameraErrorMessage(cameraError));
        }
      }
    }

    startCamera();

    return () => {
      cancelled = true;
      cameraStream?.getTracks().forEach((track) => track.stop());
      if (stream.current === cameraStream) stream.current = null;
    };
  }, [isThumb, live, cameraCycle]);

  useEffect(() => {
    if (!isThumb || !live || !ready || processing || blob) return;
    function check() {
      if (capturing.current || document.hidden || !video.current) return;
      try {
        const result = checkLiveFrame(video.current, oval.current);
        if (result) {
          setLiveHint(result.reason);
          if (result.ok) setRetryReason('');
        }
      } catch {
        // A camera track can temporarily mute when a phone switches lenses.
      }
    }
    const timer = window.setInterval(check, 1200);
    return () => window.clearInterval(timer);
  }, [isThumb, live, ready, processing, blob]);

  function showBlob(next) {
    const nextUrl = next ? URL.createObjectURL(next) : '';
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = nextUrl;
    setUrl(nextUrl);
    setBlob(next);
  }

  function stopLive() {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
    setLive(false);
    setReady(false);
    setTorch(false);
  }

  async function captureThumb(file = null) {
    if (capturing.current || (!file && (!ready || !video.current))) return;
    const id = ++operation.current;
    const current = () => mounted.current && operation.current === id;
    capturing.current = true;
    setProcessing(true);
    setError('');
    setRetryReason('');
    setLightingHint('');
    try {
      const frame = file ? await fromCloseUp(file) : await bestCameraFrame(
        video.current, oval.current, stream.current?.getVideoTracks()[0], current,
      );
      if (!current() || !frame) return;
      const result = await finishImpression(frame);
      if (!current()) return;
      if (!result.blob && !result.original) {
        setRetryReason(result.quality.reason);
        return;
      }
      review.current = result;
      setInverted(false);
      setShowOriginal(!result.blob);
      stopLive();
      showBlob(result.blob || result.original);
      setStatus('Review the captured thumb image.');
    } catch (e) {
      if (current()) setError(e.message || 'Could not process this fingerprint photo.');
    } finally {
      if (current()) {
        capturing.current = false;
        setProcessing(false);
      }
    }
  }

  function openPhoneCamera() {
    if (capturing.current || !nativeInput.current) return;
    stopLive();
    setError('');
    setRetryReason('');
    setLiveHint('align');
    nativeInput.current.value = '';
    nativeInput.current.click();
  }

  function capturePhoto() {
    const element = video.current;
    if (capturing.current || !ready || !element?.videoWidth || !element?.videoHeight) return;
    capturing.current = true;
    setProcessing(true);
    setStatus('Preparing image...');
    const canvas = document.createElement('canvas');
    canvas.width = element.videoWidth;
    canvas.height = element.videoHeight;
    canvas.getContext('2d').drawImage(element, 0, 0);
    canvas.toBlob((capturedBlob) => {
      if (!mounted.current) return;
      capturing.current = false;
      setProcessing(false);
      if (!capturedBlob) {
        setError('The camera could not create an image. Please try again.');
        return;
      }
      stopLive();
      showBlob(capturedBlob);
      setStatus('Image captured.');
    }, 'image/jpeg', 0.96);
  }

  async function swapPolarity() {
    if (capturing.current || !review.current?.impression || showOriginal) return;
    const id = ++operation.current;
    capturing.current = true;
    setProcessing(true);
    try {
      const next = await changePolarity(review.current.impression, !inverted);
      if (!mounted.current || id !== operation.current) return;
      review.current.blob = next;
      showBlob(next);
      setInverted(!inverted);
    } catch (e) {
      if (mounted.current && id === operation.current) setError(e.message);
    } finally {
      if (mounted.current && id === operation.current) {
        capturing.current = false;
        setProcessing(false);
      }
    }
  }

  function switchPhoto() {
    if (capturing.current || !review.current?.original || !review.current.blob) return;
    showBlob(showOriginal ? review.current.blob : review.current.original);
    setShowOriginal(!showOriginal);
  }

  async function toggleLight() {
    try {
      const track = stream.current?.getVideoTracks()[0];
      if (!track || !torchAvailable) {
        setLightingHint('This camera has no built-in light. Use a bright, even light source.');
        return;
      }
      await track.applyConstraints({ advanced: [{ torch: !torch }] });
      setTorch((current) => !current);
      setLightingHint('');
    } catch {
      setLightingHint('Camera light is unavailable. Use a bright, even light source.');
    }
  }

  function retake() {
    if (capturing.current) return;
    operation.current++;
    review.current = null;
    setShowOriginal(false);
    showBlob(null);
    setError('');
    setRetryReason('');
    setLightingHint('');
    setLiveHint('align');
    setInverted(false);
    setReady(false);
    setLive(true);
    setCameraCycle((cycle) => cycle + 1);
  }

  function acceptCapture() {
    if (capturing.current || !blob) return;
    if (isThumb && !(review.current?.impression || (showOriginal && review.current?.canKeepPhoto))) return;
    const suffix = blob.type === 'image/png' ? 'png' : 'jpg';
    const fileName = (isThumb && showOriginal ? 'thumb-photo' : kind) + '-' + Date.now() + '.' + suffix;
    onCapture(new File([blob], fileName, { type: blob.type }), 'camera');
    onClose();
  }

  if (isThumb) {
    const message = hints[retryReason || liveHint] || hints.align;
    const limited = review.current?.quality.reason === 'limited';
    const closeUp = Boolean(review.current?.closeUp);
    const hasPrint = Boolean(review.current?.impression);
    const canAttach = hasPrint || Boolean(showOriginal && review.current?.canKeepPhoto);
    let note = 'Check the ridge lines before using this print.';
    if (showOriginal) {
      note = canAttach
        ? 'Original thumb photo. Review it before attaching.'
        : 'Photo captured. The ridge detail is too faint. Try another photo.';
      if (review.current?.quality.reason === 'framing') note = hints.framing;
    } else if (closeUp) {
      note = limited && !review.current?.quality.broadDetail
        ? 'Close-up. Some lines are faint. Move back to include the whole thumb pad.'
        : 'Ridges visible across this close-up. Move back for the whole thumb pad.';
    } else if (limited && review.current?.washedOut) {
      note = 'Partial print. Glare hides detail in the centre. Try soft light from one side.';
    } else if (limited) {
      note = 'Partial print. Only some lines are clear in this photo.';
    }
    return (
      <Modal
        title="Thumb impression"
        onClose={onClose}
        className="thumb-camera-modal"
        shadeClassName="thumb-camera-modal-shade"
      >
        <style>{`
          .thumb-camera-modal-shade { padding:0 !important; background:#000 !important; backdrop-filter:none !important; align-items:stretch !important; justify-content:stretch !important; }
          .thumb-camera-modal { width:100vw !important; max-width:none !important; height:100dvh !important; max-height:100dvh !important; min-height:100dvh; border-radius:0 !important; overflow-y:auto !important; background:#000 !important; color:#fff !important; box-shadow:none !important; }
          .thumb-camera-modal .modal-header { display:none !important; }
          .thumb-camera-modal .modal-body.thumb-screen-body { display:block; min-height:100%; padding:calc(env(safe-area-inset-top, 0px) + 10px) 16px calc(env(safe-area-inset-bottom, 0px) + 16px); background:#000; color:#fff; }
          .thumb-camera-workflow { display:flex; flex-direction:column; gap:15px; width:100%; min-height:calc(100dvh - 28px); color:#fff; }
          .thumb-screen-header { display:grid; grid-template-columns:44px 1fr 44px; align-items:center; min-height:48px; gap:8px; }
          .thumb-screen-heading { text-align:center; min-width:0; }
          .thumb-screen-heading h2 { margin:0; color:#fff; font-family:Georgia, 'Times New Roman', serif; font-size:clamp(23px, 5vw, 30px); font-weight:500; line-height:1.15; }
          .thumb-screen-icon { display:grid; place-items:center; width:42px; height:42px; padding:0; border:0; border-radius:50%; color:#fff; background:transparent; cursor:pointer; }
          .thumb-screen-icon:disabled { opacity:.55; cursor:default; }
          .thumb-camera-stage { position:relative; width:calc(100% + 32px); height:clamp(380px, 52dvh, 820px); margin:0 -16px; overflow:hidden; background:#111; }
          .thumb-camera-stage video { display:block; width:100%; height:100%; object-fit:cover; object-position:center center; }
          .thumb-camera-stage::after { content:""; position:absolute; inset:0; pointer-events:none; background:linear-gradient(180deg,rgba(0,0,0,.55),transparent 26%,transparent 74%,rgba(0,0,0,.42)); }
          .thumb-live-oval { position:absolute; z-index:2; left:50%; top:53%; width:58%; height:61%; transform:translate(-50%,-50%); border:3px solid #d7a91f; border-radius:50%; box-shadow:0 0 0 999px rgba(0,0,0,.42),0 0 18px rgba(220,174,35,.22); pointer-events:none; }
          .thumb-live-oval.in-focus { border-color:#71e0a5; }
          .thumb-instruction-block.thumb-retry { padding:10px; border:1px solid #a35942; border-radius:12px; }
          .thumb-retry strong { display:flex; align-items:center; justify-content:center; gap:7px; color:#ffb599; }
          .thumb-native { text-align:center; }
          .thumb-native .btn { border:1px solid #888; color:#fff; background:#151515; }
          .thumb-native p { margin:5px 0 0; color:#ddd; font-size:13px; }
          .thumb-stage-instruction { position:absolute; z-index:3; top:20px; left:50%; transform:translateX(-50%); width:90%; text-align:center; color:#fff; text-shadow:0 2px 8px #000; pointer-events:none; }
          .thumb-stage-instruction strong { display:block; font-size:clamp(17px, 4vw, 22px); font-weight:700; line-height:1.3; }
          .thumb-stage-spinner { position:absolute; z-index:4; inset:0; display:grid; place-items:center; background:#0005; color:#fff; }
          .thumb-instruction-block { text-align:center; color:#d7d7d7; padding:0 4px; font-size:14px; line-height:1.55; }
          .thumb-instruction-block p { margin:0; }
          .thumb-capture-button { width:100%; min-height:64px; display:flex; align-items:center; justify-content:center; gap:10px; border:1px solid #e7bd38; border-radius:14px; background:#dfb12b; color:#17130a; font-size:19px; font-weight:800; cursor:pointer; box-shadow:0 5px 14px rgba(0,0,0,.28); }
          .thumb-capture-button:disabled { opacity:.55; cursor:not-allowed; }
          .thumb-lighting-hint { margin-top:-7px; color:#e7c45d; text-align:center; font-size:12px; line-height:1.4; }
          .thumb-result-frame { display:grid; grid-template:minmax(0,1fr) / minmax(0,1fr); width:100%; height:clamp(320px, 52dvh, 820px); min-height:320px; padding:10px; overflow:hidden; border-radius:22px; background:#fff; }
          .thumb-result-frame img { display:block; width:100%; height:100%; min-width:0; min-height:0; object-fit:contain; }
          .thumb-result-note { display:flex; align-items:center; gap:13px; padding:15px 14px; border-radius:15px; font-size:15px; line-height:1.45; }
          .thumb-result-note.good { background:#00170e; color:#f1fff8; }
          .thumb-result-note.review { background:#261f10; color:#ffeab7; }
          .thumb-result-note.poor { background:#210805; color:#fff1ef; }
          .thumb-result-note svg { flex:0 0 auto; width:28px; height:28px; }
          .thumb-result-note.good svg { color:#71e0a5; }
          .thumb-result-note.poor svg { color:#ff8e83; }
          .thumb-result-note strong { display:block; font-size:15px; font-weight:500; }
          .thumb-result-actions { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
          .thumb-result-actions .btn { min-height:60px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2px; padding:8px 10px; border-radius:13px; white-space:normal; text-align:center; font-size:15px; line-height:1.2; }
          .thumb-camera-modal .thumb-result-actions .btn.secondary { border:1px solid #aaa; background:#050505; color:#fff; }
          .thumb-camera-modal .thumb-result-actions .btn.primary { border:1px solid #e7bd38; background:#dfb12b; color:#17130a; }
          .thumb-camera-error { margin:0 0 2px; }
          .thumb-camera-error .notice { background:#24100d; border-color:#6c322a; color:#ffe4df; }
          .thumb-camera-modal .btn:focus-visible, .thumb-camera-modal button:focus-visible { outline:3px solid #fff; outline-offset:3px; }
          @media (min-width:801px) {
            .thumb-camera-workflow { max-width:560px; margin:0 auto; }
            .thumb-camera-stage { width:min(100%, 420px); height:min(52dvh, 480px); min-height:360px; margin:0 auto; border-radius:18px; }
            .thumb-result-frame { width:min(100%, 440px); height:min(48dvh, 460px); min-height:320px; margin:0 auto; }
            .thumb-instruction-block, .thumb-capture-button, .thumb-result-note, .thumb-result-actions { width:100%; max-width:520px; margin-left:auto; margin-right:auto; }
            .thumb-capture-button { align-self:center; }
          }
          @media (max-height:700px) {
            .thumb-camera-workflow { gap:10px; }
          }
          @media (max-width:800px) and (max-height:700px) {
            .thumb-camera-stage { height:43dvh; min-height:250px; }
            .thumb-result-frame { height:42dvh; min-height:250px; }
          }
          @media (min-width:801px) and (max-height:700px) {
            .thumb-camera-stage { width:min(100%, 330px); height:min(52dvh, 340px); min-height:280px; }
            .thumb-result-frame { width:min(100%, 350px); height:min(42dvh, 340px); min-height:260px; }
          }
          @media (max-width:380px) {
            .thumb-camera-modal .modal-body.thumb-screen-body { padding-left:12px; padding-right:12px; }
            .thumb-camera-stage { width:calc(100% + 24px); margin-left:-12px; margin-right:-12px; }
            .thumb-result-actions { gap:8px; }
            .thumb-result-actions .btn { font-size:13px; }
          }
          @media (prefers-reduced-motion: reduce) { .thumb-camera-modal * { scroll-behavior:auto !important; } }
        `}</style>

        <div className="modal-body thumb-screen-body">
          <div className="thumb-camera-workflow">
            <header className="thumb-screen-header">
              <button
                type="button"
                className="thumb-screen-icon"
                aria-label="Go back"
                onClick={onClose}
              >
                <ArrowLeft size={30} />
              </button>
              <div className="thumb-screen-heading">
                <h2>Thumb impression</h2>
              </div>
              <button
                type="button"
                className="thumb-screen-icon"
                aria-label={torch ? 'Turn camera light off' : 'Turn camera light on'}
                disabled={Boolean(blob) || !ready || processing}
                onClick={toggleLight}
              >
                <Flashlight size={27} />
              </button>
            </header>

            {error && <div className="thumb-camera-error"><Notice error>{error}</Notice></div>}

            <div className="thumb-camera-stage" aria-label={status} style={{ display: blob || !live ? 'none' : 'block' }}>
              <video ref={video} playsInline muted />
              {ready && (
                <>
                  <div className="thumb-stage-instruction">
                    <strong>Place the thumb inside the oval</strong>
                  </div>
                  <div ref={oval} className={'thumb-live-oval' + (liveHint === 'ready' ? ' in-focus' : '')} />
                </>
              )}
              {!ready && !error && <div className="thumb-stage-spinner"><Spinner /></div>}
            </div>

            {blob ? (
              <>
                <div className="thumb-result-frame">
                  <img src={url} alt={showOriginal ? 'Original thumb photo' : 'Processed fingerprint impression'} />
                </div>
                <div className={'thumb-result-note ' + (showOriginal || limited ? 'review' : 'good')} role="status">
                  {showOriginal || limited ? <CameraIcon size={25} /> : <Check size={27} />}
                  <strong>{note}</strong>
                </div>
                <div className="thumb-result-actions">
                  <button className="btn secondary" type="button" disabled={processing} onClick={retake}>
                    <RotateCcw size={19} />
                    <strong>Try again</strong>
                  </button>
                  {canAttach && (
                    <button className="btn primary" type="button" disabled={processing} onClick={acceptCapture}>
                      <Check size={20} />
                      <strong>{showOriginal ? 'Use thumb photo' : closeUp ? 'Use close-up' : limited ? 'Use partial print' : 'Use this print'}</strong>
                    </button>
                  )}
                  {hasPrint && review.current.original && (
                    <button className="btn secondary" type="button" disabled={processing} onClick={switchPhoto}>
                      <strong>{showOriginal ? 'View enhanced print' : 'View original photo'}</strong>
                    </button>
                  )}
                  {!showOriginal && hasPrint && (
                    <button className="btn secondary" type="button" disabled={processing} onClick={swapPolarity}>
                      <Sun size={18} />
                      <strong>Swap black and white</strong>
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className={'thumb-instruction-block' + (retryReason ? ' thumb-retry' : '')} role="status">
                  {retryReason && <strong><AlertCircle size={17} /> Print could not be captured.</strong>}
                  <p>{message}</p>
                </div>
                {live && !error ? (
                  <button
                    type="button"
                    className="thumb-capture-button"
                    disabled={!ready || processing}
                    onClick={() => captureThumb()}
                  >
                    {processing ? <Spinner /> : <CameraIcon size={23} />}
                    {processing ? 'Checking ridge detail…' : 'Take photo now'}
                  </button>
                ) : (
                  <button type="button" className="btn secondary" disabled={processing} onClick={retake}>
                    <RotateCcw size={16} /> Reopen live camera
                  </button>
                )}
                <div className="thumb-native">
                  <input
                    ref={nativeInput}
                    type="file"
                    hidden
                    accept="image/*"
                    capture="environment"
                    aria-label="Close-up fingerprint photo"
                    onCancelCapture={retake}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) captureThumb(file);
                      else retake();
                    }}
                  />
                  <button type="button" className="btn secondary" disabled={processing} onClick={openPhoneCamera}>
                    <CameraIcon size={17} /> {processing && !live ? 'Checking photo…' : 'Take or choose a close-up photo'}
                  </button>
                  <p>On a phone, centre the whole print in the photo and tap it to focus.</p>
                </div>
                {lightingHint && <div className="thumb-lighting-hint">{lightingHint}</div>}
              </>
            )}
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Take photo" onClose={onClose}>
      <div className="modal-body">
        {error && <Notice error>{error}</Notice>}
        <div className="camera-view" aria-label={status}>
          <video ref={video} playsInline muted style={{ display: blob ? 'none' : 'block' }} />
          {blob ? <img src={url} alt="Captured image" /> : null}
          {!ready && !error && <Spinner />}
        </div>
        <div className="button-row camera-buttons">
          {blob ? (
            <>
              <button className="btn secondary" type="button" onClick={retake}>
                <RotateCcw size={16} /> Retake
              </button>
              <button className="btn primary" type="button" onClick={acceptCapture}>
                <Check size={16} /> Use image
              </button>
            </>
          ) : (
            <>
              {torchAvailable && (
                <button className="btn secondary" type="button" onClick={toggleLight}>
                  <Flashlight size={16} /> {torch ? 'Light off' : 'Light'}
                </button>
              )}
              <button
                className="btn primary"
                type="button"
                disabled={!ready || processing}
                onClick={capturePhoto}
              >
                {processing ? <Spinner /> : <CameraIcon size={17} />} Capture
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
