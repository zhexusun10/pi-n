import React, { useEffect, useRef } from "react";
import { trackBackgroundPointer } from "./backgroundPointer";
import { buildGlslFragmentSource } from "../../services/customBackground";

const VERTEX_SHADER_SOURCE = `
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

interface GlslShaderCanvasProps {
  code: string;
  active?: boolean;
  className?: string;
  onError?: (error: string | null) => void;
}

/**
 * Renders user GLSL fragment shaders directly via WebGL1 without eval or inline
 * scripts, so shaders run cleanly under strict desktop CSP as well as web.
 */
export const GlslShaderCanvas: React.FC<GlslShaderCanvasProps> = React.memo(({
  code,
  active = true,
  className,
  onError,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const activeRef = useRef(active);
  activeRef.current = active;
  const controlRef = useRef<{ syncActive: () => void } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl", { alpha: true, antialias: false, preserveDrawingBuffer: false });
    if (!gl) {
      onErrorRef.current?.("WebGL is unavailable in this environment.");
      return;
    }

    const compileShader = (type: number, source: string): WebGLShader | string => {
      const shader = gl.createShader(type);
      if (!shader) return "Unable to allocate shader.";
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader) || "Shader compilation failed.";
        gl.deleteShader(shader);
        return log.trim();
      }
      return shader;
    };

    const vs = compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
    if (typeof vs === "string") {
      onErrorRef.current?.(vs);
      return;
    }

    const fsSource = buildGlslFragmentSource(code);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSource);
    if (typeof fs === "string") {
      gl.deleteShader(vs);
      onErrorRef.current?.(fs);
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      onErrorRef.current?.("Unable to allocate WebGL program.");
      return;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || "Shader link failed.";
      gl.deleteProgram(program);
      onErrorRef.current?.(log.trim());
      return;
    }

    onErrorRef.current?.(null);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const positionLoc = gl.getAttribLocation(program, "a_position");
    const iResolutionLoc = gl.getUniformLocation(program, "iResolution");
    const iTimeLoc = gl.getUniformLocation(program, "iTime");
    const iMouseLoc = gl.getUniformLocation(program, "iMouse");
    const uResolutionLoc = gl.getUniformLocation(program, "u_resolution");
    const uTimeLoc = gl.getUniformLocation(program, "u_time");
    const uMouseLoc = gl.getUniformLocation(program, "u_mouse");
    const resolutionLoc = gl.getUniformLocation(program, "resolution");
    const timeLoc = gl.getUniformLocation(program, "time");

    let mouseX = 0, mouseY = 0;
    const stopTracking = trackBackgroundPointer(canvas, (x, y) => {
      if (!activeRef.current) return;
      mouseX = x * canvas.width / canvas.clientWidth;
      mouseY = canvas.height - y * canvas.height / canvas.clientHeight;
    });
    let rafId = 0;
    const startTime = performance.now();

    const syncSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
    };

    const draw = (now: number) => {
      syncSize();
      const elapsed = (now - startTime) / 1000;
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(positionLoc);
      gl.vertexAttribPointer(positionLoc, 2, gl.FLOAT, false, 0, 0);

      if (iResolutionLoc) gl.uniform3f(iResolutionLoc, canvas.width, canvas.height, 1);
      if (iTimeLoc) gl.uniform1f(iTimeLoc, elapsed);
      if (iMouseLoc) gl.uniform4f(iMouseLoc, mouseX, mouseY, 0, 0);
      if (uResolutionLoc) gl.uniform2f(uResolutionLoc, canvas.width, canvas.height);
      if (uTimeLoc) gl.uniform1f(uTimeLoc, elapsed);
      if (uMouseLoc) gl.uniform2f(uMouseLoc, mouseX, mouseY);
      if (resolutionLoc) gl.uniform2f(resolutionLoc, canvas.width, canvas.height);
      if (timeLoc) gl.uniform1f(timeLoc, elapsed);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
      if (activeRef.current) {
        rafId = requestAnimationFrame(draw);
      } else {
        rafId = 0;
      }
    };

    const syncActive = () => {
      if (activeRef.current) {
        if (!rafId) rafId = requestAnimationFrame(draw);
      } else if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    controlRef.current = { syncActive };
    draw(startTime);

    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
      if (!activeRef.current) draw(performance.now());
    }) : null;
    observer?.observe(canvas);

    return () => {
      controlRef.current = null;
      if (rafId) cancelAnimationFrame(rafId);
      stopTracking();
      observer?.disconnect();
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    };
  }, [code]);

  useEffect(() => {
    controlRef.current?.syncActive();
  }, [active]);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
});

GlslShaderCanvas.displayName = "GlslShaderCanvas";
