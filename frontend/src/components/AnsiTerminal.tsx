import React, { useLayoutEffect, useMemo, useRef } from 'react';
import { parseAnsiText, getStyleClasses } from '../utils/ansiParser';

interface AnsiTerminalProps {
  content: string;
  className?: string;
  // Keep the view pinned to the newest output while it streams, unless the
  // user has scrolled up to read earlier lines.
  autoScroll?: boolean;
  placeholder?: boolean;
}

// Distance from the bottom (px) within which the view counts as "following".
const FOLLOW_THRESHOLD = 32;

export const AnsiTerminal: React.FC<AnsiTerminalProps> = React.memo(({ content, className = '', autoScroll = false, placeholder = false }) => {
  const segments = useMemo(() => parseAnsiText(content), [content]);
  const ref = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    followingRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD;
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!autoScroll) {
      followingRef.current = true;
      return;
    }
    if (followingRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [segments, autoScroll]);

  return (
    <div
      ref={ref}
      className={`${className}${placeholder ? ' is-placeholder' : ''}`}
      onScroll={onScroll}
      role="log"
      tabIndex={0}
    >
      {segments.map((segment, index) => {
        if (!segment.text) return null;

        const classes = getStyleClasses(segment.style);
        if (classes.length === 0) {
          return <span key={index}>{segment.text}</span>;
        }

        return (
          <span key={index} className={classes.join(' ')}>
            {segment.text}
          </span>
        );
      })}
    </div>
  );
});

AnsiTerminal.displayName = 'AnsiTerminal';
