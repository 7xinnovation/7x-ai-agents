/*!
 * Mira Pearl — web component + JS API (WebGL, no dependencies).
 * Live, GPU-rendered port of the MIRA prototype's pearl ("orb") with the Mira bird printed into the silk.
 *
 *   <script src="mira-pearl.js"></script>
 *   <mira-pearl size="58"></mira-pearl>                 nav-bar pearl, exactly as in the app
 *
 * Attributes (defaults = the app's nav-bar pearl):
 *   size    CSS px of the element (the sphere is 93% of it)     58
 *   bird    1 = Mira bird printed into the silk, 0 = plain pearl 1
 *   speed   silk time units per second                          0.46
 *   folds   fold depth                                          0.55
 *   tune    reference size the look is tuned for (keep)         160
 *   shadow  1 = the app's soft navy drop shadow                 1
 *   paused  present = frozen frame
 * Honors prefers-reduced-motion (one still frame) and pauses when off screen.
 *
 * JS API (for canvas/WebGL apps, video export, React/Vue wrappers):
 *   const p = MiraPearl.create(canvas, { speed, folds, tune, bird });  // canvas.width = height = backing px
 *   p.start(); p.stop(); p.set({ folds: .7 }); p.renderAt(silkTime); p.destroy();
 */
(function () {
  'use strict';
  var BIRD = 'M465.82,253.91c-.9-1.15-2.21-1.82-3.57-1.82-1.05,0-2.06.36-3.03,1.07-31.36,23-66,42.88-102.95,59.09-26.35,11.55-54.3,21.18-81.72,28.27,15.97-4.79,31.96-10.21,44.53-15.83,52.16-23.29,101.15-54.81,145.61-93.68,1.68-1.46,2.16-3.03,2.26-4.09.1-.96-.02-2.42-1.12-3.91-.97-1.29-2.27-2.01-3.68-2.01-1.19,0-2.37.49-3.6,1.51-69.14,57.43-126.39,88.92-182.59,108.12,13.38-5.92,85.34-33.39,148.76-95.29,13.57-13.25,26.71-25.36,37.07-36.39,2.09-2.23,2.26-5.67.37-7.81-.94-1.07-2.31-1.71-3.67-1.71-1.25,0-2.46.55-3.39,1.54-45.4,48.49-97.45,88.11-154.72,117.76-5.56,2.87-12.17,5.92-19.32,9.01,35.47-19.2,57.42-34.86,68.95-43.97,39.63-31.3,75.12-67.09,105.5-106.39.95-1.23,1.31-2.8,1-4.32-.32-1.57-1.37-3.02-2.66-3.68-.71-.35-1.57-.56-2.42-.56-1.61,0-3,.68-3.92,1.9-8.78,11.65-19.14,25.11-31.09,37.19-33.06,33.47-64.18,60.43-95.15,82.42-5.84,4.15-30.5,20.25-36.48,24.16,13.2-9.57,92.87-65.1,160.25-168.27,1.62-2.48.76-5.5-.79-7.01-1-.98-2.49-1.34-3.55-1.34-1.58,0-2.95.73-3.73,2.01-8.81,14.13-16.89,27.69-26.83,39.44-72.43,85.57-111.94,110.81-121.6,117.51-.84.62-1.45,1.07-1.85,1.35.39-.33,1.01-.77,1.85-1.35,11.74-8.86,66.47-54.44,141.91-180.05,1.04-1.74,1.14-3.54.68-5.08-.39-1.31-1.25-2.37-2.44-3-.75-.39-1.52-.59-2.3-.59-1.91,0-3.33,1.36-4.62,3.25-94.54,138.81-111.78,148.56-126.43,161.09-1.57,1.48-2.83,2.6-3.74,3.34,1.26-1.19,2.5-2.27,3.74-3.34,16.44-15.54,67.7-72.42,117.91-185.79.71-1.59.43-3.42-.48-4.87-.9-1.46-2.42-2.36-3.96-2.36h-.07c-1.71.03-3.61,1.14-4.85,3.64-69.79,140.5-101.54,159.95-110.5,171.36,11-16.12,71-86.56,99.18-194.51.4-1.53.1-3.12-.77-4.36-.94-1.35-2.54-2.23-4.09-2.23h-.17c-2.28.11-4.11,1.83-4.78,4.5-18.14,71.84-48.59,117.68-89.37,176.03,2.55-3.34-2.06,2.94,0,0,11.35-17.74,62.55-94.01,75.7-198.57.17-1.42-.16-2.8-1.01-3.89-1.11-1.43-2.78-1.94-3.87-1.94q-.19,0-.37.02c-2.53.25-4.25,1.89-4.63,4.4-14.26,93.21-59.86,167.04-68.32,182.12,52.99-93.96,48.99-148.37,51.87-200.17.16-2.91-1.54-5.28-4.06-5.76-.24-.05-.51-.07-.77-.07-2.28,0-4.8,1.72-4.98,4.91-5.56,93.91-9.28,113.92-49.07,189.78-4.09,7.79-5.99,16.72-5.43,25.68,1,16.02-14.01,83.63-46,130.8-49.78,73.42-47.04,12.11-76.51-44.5-.75-1.44-1.71-2.85-3.05-3.62-1.44-.83-3.08-1.29-5.65-1.87-2.2-.49-12.43-1.2-17.93-.27-2.03,2.3-2.49,5.04-3.39,4.28-8.31-7.04-10.22-15.22-6.5-24.15,1.27-3.07,3.06-5.59,5.29-7.88,2.42-2.47,5.06-4.58,7.91-6.49q1.19-.79,2.44-1.54c.29-1.5.7-2.9,1.2-4.21,2.69-6.97,7.77-12.42,14.4-15.14,23.92-9.81,43.57-9.6,59.55-1.6,18,9.02-26.15-30.31-36.1-51.37-22.41-47.4-36.94-136.79-39.97-187.9-.19-3.19-2.7-4.91-4.97-4.91-.27,0-.54.02-.78.07-2.52.48-4.21,2.85-4.06,5.76,6.3,120.55,43.74,213.71,59.83,220.81-45.13-39.75-67.96-146.61-76.28-202.76-.29-1.94-1.65-4.11-4.63-4.4-.12-.01-.24-.01-.37-.01-1.09,0-2.76.5-3.87,1.93-.86,1.09-1.16,2.46-1,3.89,6.52,59.85,22.52,117.39,49.87,170.42,7.74,15.02,6.7,13.12,14.59,27.14-36.3-44.62-61.98-103.31-78.14-175.02-.6-2.69-2.5-4.39-4.78-4.49h-.17c-1.54,0-3.15.87-4.09,2.22-.87,1.24-.97,2.78-.77,4.36,9.11,73.39,67.21,170.43,78.6,183.65-41.84-49.91-64.56-92.55-89.92-160.5-.98-2.63-3.14-3.61-4.84-3.64h-.08c-1.55,0-3.06.9-3.96,2.36-.91,1.46-1.08,3.24-.48,4.87,22.41,61.08,55.5,122.29,88.07,162.89-13.12-7.29-69.59-75.16-96.59-138.2-.91-2.12-2.71-3.24-4.62-3.24-.78,0-1.55.2-2.3.59-1.19.63-2.05,1.69-2.44,3-.45,1.54-.23,3.25.68,5.08,27.57,55.58,53.8,99.33,94.21,142.51.32.35-49.21-46.83-73.9-79.97-9.26-12.42-18.03-25.32-26.82-39.44-.8-1.28-2.16-2.01-3.74-2.01-1.07,0-2.56.36-3.55,1.34-1.55,1.51-2.36,4.48-.79,7.01,27.92,45.08,59.95,84.91,100.36,122.42,1.53,1.42-49.5-36.42-71.65-60.63-11.76-12.85-21.96-25.05-31.18-37.29-.92-1.22-2.31-1.9-3.92-1.9-.85,0-1.71.2-2.42.56-1.29.66-2.34,2.11-2.66,3.68-.31,1.52.05,3.1,1,4.32,30.38,39.3,61.11,72.6,100.74,103.89.48.38-71.5-49.51-100.33-80.3-.93-.99-2.13-1.54-3.39-1.54-1.36,0-2.74.64-3.67,1.71-1.89,2.14-1.72,5.58.37,7.81,12.64,13.45,24.76,25.35,37.05,36.36,18.74,16.79,44.16,37.74,68.54,54.25.17,2.3-69.65-38.4-102.29-66.99-1.21-1.07-2.4-1.59-3.64-1.59-1.41,0-2.73.73-3.7,2.04-1.1,1.48-1.22,2.94-1.12,3.9.1,1.06.58,2.62,2.26,4.09,44.46,38.87,88.03,70.04,140.18,93.32-34.93-12.22-103.35-48.17-134.71-71.17-.97-.71-1.99-1.07-3.02-1.07-1.37,0-2.68.67-3.58,1.82-.98,1.26-1.42,2.79-1.23,4.3.21,1.58,1.08,3.01,2.46,4.02,46.14,33.78,95.58,59.87,150.24,77.75.13.66-34.29-7.64-34.29-7.64-38.31-12.38-74.78-28.9-108.39-49.09-.69-.42-1.43-.64-2.21-.64-2.18,0-3.95,1.69-4.58,3.37-1,2.67-.06,5.52,2.29,6.93,46.2,27.76,98.54,50.26,152.66,63.15.04.85-98.24-22.04-142.54-43.04-.64-.3-1.29-.46-1.96-.46-1.92,0-3.69,1.33-4.56,3.44-.22.56-.36,1.15-.39,1.75-.08,2.34,1.19,4.31,3.25,5.3,34.49,16.54,70.86,29.01,111.16,38.12,8.65,1.95,28.83,5.47,38.12,7.04,0,0-103.18-14.51-136.62-26.12-.58-.2-1.15-.3-1.73-.3-1.56,0-3.06.77-4.13,2.1-.97,1.2-1.37,3.28-.96,4.94.36,1.45,1.28,2.53,2.52,2.99,32.15,11.82,72.99,20.76,109.24,23.94,7.7.67,25.98,2.36,33.73,2.73-.27,1.16-50.66,2.15-63.46,1.13-19.75-1.57-40.12-4.77-64.1-10.08q-.61-.14-1.23-.14c-2.81,0-5.08,2.15-5.3,4.98-.1,1.37.15,4.66,4.72,5.75,33.1,7.81,68.12,11.77,104.09,11.77,4.37,0,20.34-.59,24.77-.71.07,1.75-40.5,7.89-54.92,7.89-19.91,0-39.82-1.36-59.18-4.06-.26-.03-.52-.05-.78-.05-2.29,0-4.16,1.47-4.89,3.85-.44,1.45-.22,3.2.56,4.58.78,1.33,2.04,2.21,3.47,2.4,20.07,2.72,40.59,4.11,61,4.11,15.85,0,31.97-.85,47.97-2.5,1.21,1.79-44.97,11.8-70.15,12.11l-21.98-.55c-2.13,0-4,1.21-4.88,3.17-.71,1.56-.61,3.73.23,5.27.77,1.4,2.07,2.24,3.58,2.3,6.91.28,13.82.42,20.54.42h0c24.29,0,46.99-1.77,69.4-5.41,5.79-.94,11.84-2.04,18.01-3.27,1.81,1.55-57.52,18.22-88.95,19.78-2.73.14-4.55,2.67-4.74,5.04-.12,1.48.3,2.88,1.18,3.93.92,1.1,2.29,1.7,3.85,1.7h.28c34.05-1.49,69.05-7.42,104.05-17.62,1.8,1.42-54.65,22.9-85.22,27.22-3.06.43-3.94,3.01-4.24,3.86-.58,1.67-.03,3.46.68,4.58.87,1.38,2.21,2.17,3.66,2.17h0c.14,0,.28,0,.42-.02,17.65-1.88,34.28-5.75,46.8-8.92,18.01-4.54,36.01-10.3,53.55-17.11,1.82,1.3-51.04,27.04-79.95,33.8-2.75.64-3.98,3.51-3.75,5.89.27,2.8,2.24,4.76,4.79,4.76.42,0,.85-.06,1.29-.16,31.95-7.55,63.32-18.82,93.29-33.52,1.84,1.2-46.2,30.19-73.28,39.21-1.3.43-2.33,1.43-2.91,2.8-.58,1.38-.64,3.03-.13,4.29.64,1.57,2.37,3.26,4.71,3.26.51,0,1.02-.08,1.51-.25,29.55-9.75,58.38-23.03,85.79-39.45q41.04,24.61,85.88,39.45c.49.17,1,.25,1.51.25,2.33,0,4.07-1.69,4.71-3.26.5-1.26.45-2.91-.13-4.29-.58-1.37-1.61-2.37-2.91-2.8-53.3-17.75-105.49-47.69-145.54-83.22,23.57,17.32,48.45,32.38,74.11,44.84,29.51,14.33,60.27,25.33,91.44,32.69.44.1.87.16,1.28.16,2.56,0,4.53-1.96,4.8-4.76.24-2.38-1-5.25-3.75-5.89-54.89-12.83-108.81-37.56-156.92-71.88,41.69,25.31,85.52,43.85,130.52,55.19,12.52,3.17,29.16,7.04,46.8,8.92q.21.02.42.02c1.45,0,2.79-.79,3.66-2.17.71-1.12,1.26-2.91.68-4.58-.3-.85-1.18-3.43-4.24-3.86-56.06-7.91-110.87-27.09-163.26-57.08,59.97,28.53,122.47,44.87,182.09,47.48h.28c1.55,0,2.92-.6,3.85-1.7.88-1.05,1.3-2.45,1.18-3.93-.19-2.37-2.01-4.9-4.74-5.04-33.91-1.68-68.16-7.5-101.8-17.26-22.45-6.52-45.12-14.94-67.72-25.14,31.76,11.71,64.8,20.39,98.58,25.89,22.41,3.64,45.11,5.41,69.4,5.41,6.72,0,13.63-.14,20.53-.42,1.51-.06,2.81-.9,3.59-2.3.84-1.54.94-3.71.23-5.27-.88-1.96-2.75-3.17-4.88-3.17l-21.97.55c-49.08-.58-98.08-9.19-148.75-26.2,10.54,2.7,21.23,4.88,33.35,7.29,31.07,6.17,62.43,9.3,93.19,9.3,20.4,0,40.94-1.39,61.02-4.11,1.43-.19,2.7-1.07,3.47-2.4.79-1.38,1-3.13.56-4.58-.72-2.38-2.6-3.85-4.89-3.85-.26,0-.52.02-.77.05-19.08,2.66-38.95,4-59.07,4-38.31,0-77.77-4.73-117.77-14.09,11.67,1.82,23.05,3.13,35.44,4.36,17.57,1.74,35.08,2.62,52.04,2.62,35.96,0,70.99-3.97,104.11-11.78,4.57-1.09,4.82-4.38,4.72-5.74-.22-2.84-2.49-4.99-5.3-4.99q-.62,0-1.23.14c-23.97,5.31-44.35,8.51-64.1,10.08-12.84,1.02-25.89,1.54-38.79,1.54-19.35,0-55.83-1.37-75.62-3.68,5.98.19,28.69.49,34.66.49,16.36,0,33.19-.74,50.02-2.21,36.25-3.18,77.09-12.12,109.24-23.94,1.24-.46,2.16-1.54,2.52-2.99.41-1.66,0-3.74-.96-4.94-1.07-1.33-2.57-2.1-4.13-2.1-.57,0-1.15.1-1.72.3-33.45,11.61-68.45,19.23-104.01,22.64-7.38.71-74.59,5.35-81.35,5.76,9.26-1.56,78.21-7.37,86.85-9.32,40.3-9.11,76.66-21.58,111.16-38.12,1.43-.69,2.49-1.85,2.97-3.29.43-1.32.36-2.73-.21-3.99-.9-1.97-2.61-3.21-4.46-3.21-.67,0-1.32.16-1.95.46-54.17,25.67-129.6,44.51-189.86,50.48,66.7-11.93,144.62-37.33,199.97-70.59,2.35-1.41,3.29-4.27,2.29-6.93-.63-1.68-2.4-3.37-4.58-3.37-.78,0-1.52.22-2.21.64-33.62,20.2-70.08,36.71-108.39,49.09l-25.81,7.54c-20.31,5.43-35.18,8.84-53.95,11.69,72.7-16.92,139-47.82,195.71-89.34,1.38-1.01,2.26-2.44,2.46-4.02C467.24,256.7,466.8,255.17,465.82,253.91Z';
  var VS = 'attribute vec2 aPos; void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }';
  var FS = "// Mira Pearl \u2014 fragment shader (GLSL ES 1.00, works in WebGL 1 and 2)\n// GPU port of the prototype's Canvas 2D reference (reference/mira-pearl-reference.js).\n// Draw one full-screen quad over a square viewport of uRes x uRes pixels.\n// Output is PREMULTIPLIED alpha (transparent outside the sphere).\n//\n// Uniforms (nav-bar pearl values in brackets):\n//   uRes   output size in px, square                      [58pt x screen scale]\n//   uTime  silk time = 3.0 + 0.46 * seconds               [speed 0.46/s, start 3.0]\n//   uAmp   fold depth                                      [0.55]\n//   uRefN  size the look is tuned for (keep it fixed)      [160.0]\n//   uLogo  Mira bird printed into the silk, 0..1          [1.0]\n//   uMask  bird mask texture (alpha), square, bird placed in the pearl frame\n//          (assets/mira-bird-mask-1024.png, linear filtering, clamp to edge)\n\nprecision highp float;\n\nuniform vec2 uRes;\nuniform float uTime;\nuniform float uAmp;\nuniform float uRefN;\nuniform float uLogo;\nuniform sampler2D uMask;\n\n// fold height of the silk at reference pixel p (canvas convention: y down)\nfloat foldH(vec2 p, float C, float R, vec4 rot, vec3 tt) {\n  float x = (p.x - C) / R, y = (p.y - C) / R, r2 = x * x + y * y;\n  if (r2 > 1.1) return 0.0;\n  float z = sqrt(max(0.0, 1.0 - r2));\n  float x1 = x * rot.x + z * rot.y, z1 = -x * rot.y + z * rot.x;\n  float y2 = y * rot.z - z1 * rot.w, z2 = y * rot.w + z1 * rot.z;\n  float w1 = sin(2.6 * y2 + 1.9 * z2 + tt.x), w2 = sin(2.1 * x1 - 2.7 * z2 - tt.y);\n  return sin(6.2 * (0.74 * x1 + 0.67 * y2) + 2.4 * w1 + 1.6 * w2 + sin(3.3 * z2 + tt.z));\n}\n\nvoid main() {\n  float N = uRefN, C = N * 0.5, R = C * 0.93, t = uTime;\n  float sc = N / uRes.x;                                   // reference px per output px\n  vec2 q = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);  // output px, y down\n  vec2 p = q * sc - 0.5;                                   // reference px (integer = canvas pixel)\n  float x = (p.x - C) / R, y = (p.y - C) / R, r2 = x * x + y * y;\n  if (r2 > 1.1) { gl_FragColor = vec4(0.0); return; }\n\n  float a = t * 0.42;\n  vec4 rot = vec4(cos(a), sin(a), cos(0.55), sin(0.55));\n  vec3 tt = vec3(t * 0.6, t * 0.45, t * 0.33);\n\n  float r = sqrt(r2);\n  float edge = 1.0;\n  if (r > 0.85) { float an = atan(y, x); edge = 1.0 + 0.005 * sin(5.0 * an + t * 0.8) + 0.004 * sin(3.0 * an - t * 0.5); }\n  float al = clamp((edge - r) * R / sc / 1.3, 0.0, 1.0);\n  if (al <= 0.0) { gl_FragColor = vec4(0.0); return; }\n\n  float z = sqrt(max(0.0001, 1.0 - min(r2, 1.0)));\n  float h = foldH(p, C, R, rot, tt);\n  float hx = foldH(p + vec2(1.0, 0.0), C, R, rot, tt) - foldH(p - vec2(1.0, 0.0), C, R, rot, tt);\n  float hy = foldH(p + vec2(0.0, 1.0), C, R, rot, tt) - foldH(p - vec2(0.0, 1.0), C, R, rot, tt);\n  float kz = 5.5 * uAmp * sqrt(z);\n  vec3 n = normalize(vec3(x - hx * kz, y - hy * kz, z));\n  float dif = max(0.0, dot(n, vec3(-0.45, -0.55, 0.7)));\n  float sp = pow(max(0.0, dot(n, vec3(-0.25, -0.31, 0.92))), 32.0);\n  float fr = (1.0 - z) * (1.0 - z);\n  float ao = 0.9 + 0.1 * h * sqrt(z);\n  float lum = (0.42 + 0.58 * dif) * ao * (0.84 + 0.16 * z);\n\n  // white body shading toward a cool blue-grey in the folds (0..255 like the reference)\n  vec3 col = vec3(160.0, 173.0, 192.0) + (vec3(253.0, 254.0, 255.0) - vec3(160.0, 173.0, 192.0)) * lum;\n  // pearl sheen: blue on the left limb, peach on the right\n  float u = (x + 1.0) * 0.5;\n  vec3 pc = vec3(186.0 + 54.0 * u, 208.0 + 6.0 * u, 238.0 - 46.0 * u);\n  col += (pc - col) * min(0.45, fr * 0.6);\n\n  // the Mira bird, printed into the silk: pushed along the folds and lit with them\n  if (uLogo > 0.005 && r < 0.8) {\n    float Lk = N / 352.0;\n    float LD = 90.0 * uAmp * Lk * (N < 200.0 ? 0.55 : 1.0);\n    float wv = 2.2 * Lk * sin(t * 1.3 + y * 3.1) * (1.0 - r);\n    vec2 s = vec2(p.x - hx * LD + wv, p.y - hy * LD + h * 1.6 * Lk);\n    if (s.x >= 0.0 && s.y >= 0.0 && s.x < N - 1.0 && s.y < N - 1.0) {\n      float la = texture2D(uMask, (s + 0.5) / N).a * uLogo * 0.93;\n      float ll = 0.5 + 0.62 * lum;\n      col += (vec3(89.0, 109.0, 132.0) * ll - col) * la;\n    }\n  }\n  col = min(vec3(255.0), col + sp * 110.0) / 255.0;\n  gl_FragColor = vec4(col * al, al);\n}\n";
  var DEF = { speed: 0.46, folds: 0.55, tune: 160, bird: 1, start: 3.0 };
  var maskCanvas = null;
  function birdMask() { // white bird on transparent, in the pearl's 352 frame, 1024 px
    if (maskCanvas) return maskCanvas;
    var S = 1024, k = S / 352, c = document.createElement('canvas'); c.width = c.height = S;
    var x = c.getContext('2d');
    x.setTransform(170 * k / 467.09, 0, 0, 184 * k / 506.39, 91 * k, 86 * k);
    x.fillStyle = '#fff'; x.fill(new Path2D(BIRD));
    return (maskCanvas = c);
  }
  function sh(gl, type, src) {
    var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function create(canvas, opts) {
    var o = Object.assign({}, DEF, opts || {});
    var gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false, preserveDrawingBuffer: !!o.preserve });
    if (!gl) throw new Error('WebGL not available');
    var pr = gl.createProgram();
    gl.attachShader(pr, sh(gl, gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl, gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    var ap = gl.getAttribLocation(pr, 'aPos'); gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 2, gl.FLOAT, false, 0, 0);
    var tex = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, o.mask || birdMask());
    var mw = (o.mask || birdMask()).width, pot = (mw & (mw - 1)) === 0; // 1024 by default: mipmaps keep the bird clean at small sizes
    if (pot) gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, pot ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var U = {}; ['uRes', 'uTime', 'uAmp', 'uRefN', 'uLogo', 'uMask'].forEach(function (n) { U[n] = gl.getUniformLocation(pr, n); });
    gl.uniform1i(U.uMask, 0);
    var raf = 0, last = 0, t = o.start;
    function renderAt(st) {
      var w = canvas.width; gl.viewport(0, 0, w, canvas.height);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(U.uRes, w, canvas.height); gl.uniform1f(U.uTime, st); gl.uniform1f(U.uAmp, o.folds);
      gl.uniform1f(U.uRefN, o.tune); gl.uniform1f(U.uLogo, o.bird);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    function frame(now) {
      var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
      t += dt * o.speed; renderAt(t); raf = requestAnimationFrame(frame);
    }
    return {
      gl: gl,
      start: function () { if (!raf) { last = 0; raf = requestAnimationFrame(frame); } },
      stop: function () { cancelAnimationFrame(raf); raf = 0; },
      set: function (x) { Object.assign(o, x); if (!raf) renderAt(t); },
      time: function () { return t; },
      renderAt: function (st) { t = st; renderAt(st); },
      destroy: function () { cancelAnimationFrame(raf); raf = 0; var e = gl.getExtension('WEBGL_lose_context'); if (e) e.loseContext(); }
    };
  }

  var RM = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  function num(el, n, d) { var v = parseFloat(el.getAttribute(n)); return isNaN(v) ? d : v; }
  if (window.customElements && !customElements.get('mira-pearl')) {
    customElements.define('mira-pearl', class extends HTMLElement {
      static get observedAttributes() { return ['size', 'bird', 'speed', 'folds', 'tune', 'shadow', 'paused']; }
      connectedCallback() {
        if (!this.cv) {
          this.cv = document.createElement('canvas');
          this.cv.style.cssText = 'display:block;width:100%;height:100%;border-radius:50%';
          this.style.display = this.style.display || 'inline-block';
          this.appendChild(this.cv);
        }
        this.layout();
        if (!this.p) { try { this.p = create(this.cv, this.opts()); } catch (e) { console.warn('mira-pearl:', e); return; } }
        var self = this;
        this.io = new IntersectionObserver(function (es) { self.vis = es[0].isIntersecting; self.run(); }); this.io.observe(this);
        this.run();
      }
      disconnectedCallback() { if (this.io) this.io.disconnect(); if (this.p) { this.p.destroy(); this.p = null; } }
      attributeChangedCallback() { if (!this.p) return; this.layout(); this.p.set(this.opts()); this.run(); }
      opts() { return { speed: num(this, 'speed', DEF.speed), folds: num(this, 'folds', DEF.folds), tune: num(this, 'tune', DEF.tune), bird: num(this, 'bird', DEF.bird) }; }
      layout() {
        var s = num(this, 'size', 58), dpr = Math.min(3, window.devicePixelRatio || 1), px = Math.round(s * dpr);
        this.style.width = this.style.height = s + 'px';
        if (this.cv.width !== px) { this.cv.width = this.cv.height = px; }
        var k = s / 58; // the app's shadow at 58 pt, scaled with the size
        this.cv.style.filter = num(this, 'shadow', 1) ? 'drop-shadow(0 ' + (5 * k) + 'px ' + (10 * k) + 'px rgba(14,64,89,.26)) drop-shadow(0 ' + k + 'px ' + (3 * k) + 'px rgba(14,64,89,.16))' : 'none';
        if (this.p) this.p.set({});
      }
      run() {
        if (!this.p) return;
        if (this.hasAttribute('paused') || RM.matches || this.vis === false) { this.p.stop(); this.p.set({}); } else this.p.start();
      }
    });
  }
  window.MiraPearl = { create: create, defaults: DEF, birdPath: BIRD, birdMask: birdMask, fragmentShader: FS };
})();
