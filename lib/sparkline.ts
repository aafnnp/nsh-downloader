/**
 * The points of a speed curve, in canvas coordinates: x by sample index,
 * y by the sample's share of the peak. Empty draws nothing; one sample is
 * a flat line at its own height.
 */
export function sparklinePoints(samples: number[], width: number, height: number): [number, number][] {
  if (samples.length === 0) return [];
  const peak = Math.max(1, ...samples);
  const y = (value: number) => height - (value / peak) * (height - 1);
  if (samples.length === 1) return [
    [0, y(samples[0])],
    [width, y(samples[0])],
  ];
  return samples.map((value, index) => [(index / (samples.length - 1)) * width, y(value)]);
}
