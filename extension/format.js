const inputWidth = 1920;
const inputHeight = 1080;
const inputBytes = inputWidth * inputHeight * 3 / 2;
const defaultOutput = "2160p";
const outputProfiles = new Map([
  ["1440p", { width: 2560, height: 1440, label: "2K (1440p)" }],
  ["1800p", { width: 3200, height: 1800, label: "1800p" }],
  ["2160p", { width: 3840, height: 2160, label: "4K (2160p)" }]
]);

function detailLevel(value) {
  if (value === 2) return 2;
  return value === true || value === 1 ? 1 : 0;
}
