/** Ask Claude's mascot: the little orange pixel creature from Claude Code's welcome screen, as pixel art. */
export function ClawBot({ className, title, ref }: { className?: string; title?: string; ref?: React.Ref<SVGSVGElement> }) {
  return (
    <svg
      ref={ref}
      viewBox="-0.5 -2 17 14"
      className={className}
      shapeRendering="crispEdges"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <g fill="#d97757">
        {/* body */}
        <rect x="2" y="0" width="12" height="8" />
        {/* arms */}
        <rect x="0" y="4" width="2" height="2" />
        <rect x="14" y="4" width="2" height="2" />
        {/* legs */}
        <rect x="3" y="8" width="1" height="2" />
        <rect x="5" y="8" width="1" height="2" />
        <rect x="10" y="8" width="1" height="2" />
        <rect x="12" y="8" width="1" height="2" />
      </g>
      {/* eyes */}
      <g fill="#100e0d">
        <rect x="4" y="2" width="1" height="2" />
        <rect x="11" y="2" width="1" height="2" />
      </g>
    </svg>
  );
}
