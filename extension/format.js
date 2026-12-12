const sourceHeights = new Set([144, 240, 360, 480, 720, 1080, 1440]);
function supportedInput(width, height) {
  return sourceHeights.has(height) && Number.isInteger(width) && width <= 2560 &&
    width % 2 === 0 && Math.abs(width * 9 - height * 16) <= 18;
}
// Build references, independent of the preset selected by the NVIDIA driver.
const dlssSdkVersion = "310.9.16";
const fsrReferenceVersion = "1.20210629";
const defaultOutput = "2160p";
const autoOutput = "auto";
const outputProfiles = new Map([
  ["1080p", { width: 1920, height: 1080, label: "Full HD (1080p)" }],
  ["1440p", { width: 2560, height: 1440, label: "2K (1440p)" }],
  ["1800p", { width: 3200, height: 1800, label: "1800p" }],
  ["2160p", { width: 3840, height: 2160, label: "4K (2160p)" }]
]);

function detailLevel(value) {
  if (value === 3) return 3;
  if (value === 2) return 2;
  return value === true || value === 1 ? 1 : 0;
}
