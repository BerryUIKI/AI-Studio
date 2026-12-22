import { useUiText } from '../../i18n/useUiText';
import { errorMessage as getErrorMessage } from '../../utils/errors';
import { fetchWithSession } from '../../api/session';
import { Dialog } from '../ui/Dialog';
import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Eraser,
  FlipHorizontal,
  Loader2,
  Paintbrush,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { useProjectStore } from '../../stores/useProjectStore';
import { useCreativeStore } from '../../stores/useCreativeStore';
import { useCreationReadiness } from './CreationSetup';
import { CreativeTaskFeedback } from './CreativeTaskFeedback';

export const InpaintModal = () => {
  const ui = useUiText();
  const { ready } = useCreationReadiness('inpaint');
  const { inpaintModalOpen, referenceImage, closeModals, executeCreativeAction, isGenerating } =
    useCreativeStore(useShallow((state) => ({
      inpaintModalOpen: state.inpaintModalOpen, referenceImage: state.referenceImage,
      closeModals: state.closeModals, executeCreativeAction: state.executeCreativeAction,
      isGenerating: state.isGenerating,
    })));
  const [inpaintPrompt, setInpaintPrompt] = useState('');
  const [brushSize, setBrushSize] = useState(32);
  const [tool, setTool] = useState<'brush' | 'eraser'>('brush');
  const [isDrawing, setIsDrawing] = useState(false);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (inpaintModalOpen && referenceImage) {
      setInpaintPrompt(referenceImage.provenance?.prompt || '');
      setTool('brush');

      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = referenceImage.imageUrl;
      img.onload = () => {
        imageRef.current = img;
        const canvas = canvasRef.current;
        if (canvas) {
          canvas.width = img.naturalWidth || 512;
          canvas.height = img.naturalHeight || 512;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
          }
        }
      };
    }
  }, [inpaintModalOpen, referenceImage]);

  if (!inpaintModalOpen || !referenceImage) return null;

  const startDrawing = (e: React.MouseEvent<HTMLCanvasElement>) => {
    setIsDrawing(true);
    draw(e);
  };

  const stopDrawing = () => {
    setIsDrawing(false);
  };

  const draw = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();

    // Update screen cursor preview
    setCursorPos({ x: e.clientX, y: e.clientY });

    if (!isDrawing && e.type !== 'mousedown') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    if (tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath();
      ctx.arc(x, y, brushSize * (scaleX || 1), 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = 'rgba(255, 255, 255, 1.0)';
      ctx.beginPath();
      ctx.arc(x, y, brushSize * (scaleX || 1), 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const handleClear = () => {
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
  };

  const handleInvert = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3];
      if (alpha > 0) {
        data[i + 3] = 0;
      } else {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        data[i + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  };

  const handleSubmit = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !referenceImage?.assetId || isGenerating || !ready) return;

    const projectId = useProjectStore.getState().currentProject?.id;
    const stillEditing = () => useProjectStore.getState().currentProject?.id === projectId
      && canvasRef.current === canvas;
    canvas.toBlob(async (blob) => {
      if (!blob || !stillEditing()) return;
      const formData = new FormData();
      formData.append('file', blob, 'inpaint_mask.png');

      try {
        const uploadResp = await fetchWithSession('/api/v1/creative/upload', {
          method: 'POST',
          body: formData,
        });
        if (!uploadResp.ok) throw new Error(ui("ui_failed_to_upload_mask"));
        const maskAsset = await uploadResp.json();

        if (!stillEditing()) return;
        const res = await executeCreativeAction({
          action: 'inpaint',
          prompt: inpaintPrompt,
          input_image_id: referenceImage.assetId,
          mask_image_id: maskAsset.id,
        });

        if (stillEditing() && res && res.success) {
          closeModals();
        }
      } catch (err: unknown) {
        if (!stillEditing()) return;
        useCreativeStore.setState({ error: getErrorMessage(err, ui("ui_inpainting_failed")) });
      }
    }, 'image/png');
  };

  return (
    <Dialog title={ui("ui_inpaint_image")} onClose={closeModals} className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-md p-4 animate-in fade-in duration-150">
      <div
        ref={containerRef}
        className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-4xl max-h-[92vh] flex flex-col shadow-2xl shadow-slate-950/90 overflow-y-auto"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-slate-900/60">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
              <Paintbrush className="w-4 h-4" />
            </div>
            <div>
              <h2 className="font-semibold text-sm text-slate-100">{ui("ui_in_place_canvas_mask_studio")}</h2>
              <p className="text-[11px] text-slate-400">{ui("ui_paint_the_regions_you_want_the_ai_to")}</p>
            </div>
          </div>
          <button
            onClick={closeModals}
            aria-label={ui("ui_close_dialog")}
            className="p-1.5 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Canvas Workspace */}
        <div className="px-4 py-2"><CreativeTaskFeedback /></div>
        <div className="flex-1 overflow-auto p-4 flex items-center justify-center bg-slate-950/70 relative min-h-[380px]">
          <div className="relative inline-block max-w-full max-h-[55vh] select-none rounded-xl overflow-hidden shadow-2xl border border-slate-800">
            {/* Background source image */}
            <img
              src={referenceImage.imageUrl}
              alt={ui("ui_source")}
              className="max-w-full max-h-[55vh] object-contain select-none pointer-events-none"
            />
            {/* Mask Drawing Canvas overlay */}
            <canvas
              ref={canvasRef}
              onMouseDown={startDrawing}
              onMouseUp={stopDrawing}
              onMouseMove={draw}
              onMouseEnter={() => setCursorPos(null)}
              onMouseLeave={() => {
                stopDrawing();
                setCursorPos(null);
              }}
              className="absolute inset-0 w-full h-full cursor-none opacity-80 mix-blend-screen"
              aria-label={ui("ui_image_mask_painted_regions_will_be_edited")}
            />
          </div>

          {/* Floating Brush Cursor Indicator */}
          {cursorPos && (
            <div
              className={`fixed pointer-events-none rounded-full border transform -translate-x-1/2 -translate-y-1/2 z-50 ${
                tool === 'eraser'
                  ? 'border-rose-400 bg-rose-500/20'
                  : 'border-amber-300 bg-amber-400/20'
              }`}
              style={{
                left: cursorPos.x,
                top: cursorPos.y,
                width: brushSize * 2,
                height: brushSize * 2,
              }}
            />
          )}
        </div>

        {/* Drawing & Mask Editing Toolbar (Issue #35) */}
        <div className="p-4 bg-slate-900 border-t border-slate-800 flex flex-col gap-3">
          <button type="button" className="self-start rounded border border-slate-700 px-3 py-2 text-sm" onClick={() => {
            const canvas = canvasRef.current;
            const context = canvas?.getContext('2d');
            if (!canvas || !context) return;
            context.globalCompositeOperation = 'source-over';
            context.fillStyle = 'white';
            context.fillRect(canvas.width / 4, canvas.height / 4, canvas.width / 2, canvas.height / 2);
          }}>{ui("ui_mark_the_center_region_for_editing")}</button>
          <div className="flex flex-wrap items-center justify-between text-xs gap-3">
            {/* Tool Selection: Brush vs Eraser */}
            <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
              <button
                type="button"
                onClick={() => setTool('brush')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                  tool === 'brush'
                    ? 'bg-amber-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Paintbrush className="w-3.5 h-3.5" />
                <span>{ui("ui_brush")}</span>
              </button>
              <button
                type="button"
                onClick={() => setTool('eraser')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                  tool === 'eraser'
                    ? 'bg-rose-500 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Eraser className="w-3.5 h-3.5" />
                <span>{ui("ui_eraser")}</span>
              </button>
            </div>

            {/* Brush Size Slider */}
            <div className="flex items-center gap-2 text-slate-300 bg-slate-950 px-3 py-1.5 rounded-xl border border-slate-800">
              <span className="text-[11px] text-slate-400">{ui("ui_size")}</span>
              <input
                type="range"
                min="6"
                max="80"
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="w-28 accent-amber-500 cursor-pointer"
              />
              <span className="font-mono text-xs text-amber-300 w-8">{brushSize}{ui("ui_px")}</span>
            </div>

            {/* Mask Actions: Invert & Clear */}
            <div className="flex items-center gap-1.5">
              <button
                onClick={handleInvert}
                title={ui("ui_invert_mask_selection")}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition"
              >
                <FlipHorizontal className="w-3.5 h-3.5" />
                <span>{ui("ui_invert")}</span>
              </button>
              <button
                onClick={handleClear}
                title={ui("ui_clear_all_mask_strokes")}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{ui("ui_clear")}</span>
              </button>
            </div>
          </div>

          {/* Prompt and Inpaint Submission */}
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={inpaintPrompt}
              onChange={(e) => setInpaintPrompt(e.target.value)}
              placeholder={ui("ui_describe_what_should_be_synthesized_in_the_masked")}
              className="flex-1 bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 transition"
              disabled={isGenerating}
            />
            <button
              onClick={handleSubmit}
              disabled={isGenerating || !inpaintPrompt.trim() || !ready}
              className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white text-sm font-medium shadow-lg shadow-amber-600/20 transition whitespace-nowrap"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{ui("ui_inpainting")}</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  <span>{ui("ui_synthesize")}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
};
