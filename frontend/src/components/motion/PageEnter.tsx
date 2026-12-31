import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import styles from "./PageEnter.module.css";

type Props = {
  children: ReactNode;
  className?: string;
  delay?: number;
};

export function PageEnter({ children, className, delay = 0 }: Props) {
  return (
    <div
      className={cn(styles.enter, className)}
      style={delay ? { animationDelay: `${delay}s` } : undefined}
    >
      {children}
    </div>
  );
}