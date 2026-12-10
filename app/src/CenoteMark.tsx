import { useId } from "react";

// Five rounded bars, the same construction as Hearth's flame and Pulsewave's
// waveform marks (see hearth.css), arranged as a well: high walls, a deep
// centre. Gradient from water blue down to the studio purple.
const BAR_HEIGHTS = [1, 0.62, 0.34, 0.62, 1];
const WIDTH = 40;
const HEIGHT = 28;
const BAR_WIDTH = 5;
const GAP = 3.75;

export function CenoteMark({ animated = false }: { animated?: boolean }) {
  const gradientId = `cenote-gradient-${useId().replace(/:/g, "")}`;
  return (
    <svg
      width={WIDTH}
      height={HEIGHT}
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="brand-mark"
      aria-label="Cenote logo"
      role="img"
    >
      {BAR_HEIGHTS.map((h, i) => {
        const barHeight = h * HEIGHT;
        return (
          <rect
            key={i}
            x={i * (BAR_WIDTH + GAP)}
            y={HEIGHT - barHeight}
            width={BAR_WIDTH}
            height={barHeight}
            rx={BAR_WIDTH / 2}
            fill={`url(#${gradientId})`}
            className={animated ? "well-bar" : undefined}
            style={animated ? { animationDelay: `${i * 0.22}s` } : undefined}
          />
        );
      })}
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2EC4FF" />
          <stop offset="100%" stopColor="#7B2FBE" />
        </linearGradient>
      </defs>
    </svg>
  );
}
