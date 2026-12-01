import { Canvas, token } from "nsh";
import { sparklinePoints } from "../lib/sparkline";

export interface SpeedSparklineProps {
  samples: () => number[];
  /** Read first in `draw`, so its signal repaints the curve. */
  redraw: () => unknown;
  /** The drawn height: a tall curve gets the heavier line. */
  height: number;
  class?: string;
}

/** A download's recent speed as a canvas curve; an empty history is a dashed baseline. */
export function SpeedSparkline(props: SpeedSparklineProps) {
  return (
    <Canvas
      class={props.class}
      accessibilityElementsHidden
      draw={(cx, size) => {
        props.redraw();
        const samples = props.samples();
        cx.lineWidth = props.height >= 40 ? 1.5 : 1;
        if (samples.length === 0) {
          cx.strokeStyle = token("muted-foreground");
          cx.beginPath();
          const y = size.height - 0.5;
          for (let x = 0; x < size.width; x += 4) {
            cx.moveTo(x, y);
            cx.lineTo(Math.min(x + 2, size.width), y);
          }
          cx.stroke();
          return;
        }
        cx.strokeStyle = token("primary");
        cx.beginPath();
        sparklinePoints(samples, size.width, size.height).forEach(([x, y], index) => {
          if (index === 0) cx.moveTo(x, y);
          else cx.lineTo(x, y);
        });
        cx.stroke();
      }}
    />
  );
}
