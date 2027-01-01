import React from "react";
import { useCustomLandingBackground, useLandingBackground } from "../../services/displayPreferences";
import { CustomBackground } from "./CustomBackground";
import { PixelField } from "./PixelField";

export function LandingBackground({ active }: { active: boolean }) {
  const background = useLandingBackground();
  const custom = useCustomLandingBackground();

  return (
    <div className="landing-background" data-background={background} aria-hidden="true">
      {background === "grid" && <div className="landing-page-grid" />}
      {background === "pixels" && <PixelField />}
      {background === "custom" && custom && <CustomBackground background={custom} active={active} />}
    </div>
  );
}
