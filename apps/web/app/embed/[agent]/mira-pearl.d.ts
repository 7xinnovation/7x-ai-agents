/**
 * The Mira Pearl web component (public/mira-pearl.js, from the Mira Pearl Dev
 * Kit) as a JSX element. Attributes as the kit documents them.
 */
import type React from "react";

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "mira-pearl": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        size?: number | string;
        bird?: number | string;
        speed?: number | string;
        folds?: number | string;
        tune?: number | string;
        shadow?: number | string;
        paused?: boolean;
      };
    }
  }
}
