/** 3D effects of a temporary slope after SGI's guidance (see model/sgi3d.ts). */

export interface Sgi3dOptions {
  /** Length of the critical stretch L (m), the stage of the excavation open at a time. */
  length: number;
  /**
   * F_2D,överstark,min of the adjacent stretches (eq. 2-4). Not set:
   * infinitely overstrong adjacent stability (eq. 2-1).
   */
  overstrongF2D?: number;
  /** Materials not counted in the end faces, by name (besides friction soil). */
  excludeMaterials?: readonly string[];
  /** Size of the integration cells (m), at least: coarser to keep a large model to about 400 000 cells. Default 0.05. */
  cellSize?: number;
  /**
   * Limit F_3D to 1.25 × F_2D,krit,min. Not set: limited. The annex asks for
   * care above about 25 % and sets no limit; this one is cSlope's choice.
   */
  capF3D?: boolean;
}

/** One analysed surface with its 3D factor, its circle in model space. */
export interface Sgi3dSurface {
  cx: number;
  cy: number;
  radius: number;
  /** F_2D of the surface. */
  f2d: number;
  /** Driving moment M_E (kNm per metre). */
  drivingMoment: number;
  /** Area of cohesive soil in the end face counted (m²). */
  endFaceArea: number;
  /** ∫ c_u r dA over that area (kNm per end face). */
  endFaceMoment: number;
  /** F_P, plane end faces (eq. 2-3). */
  fp: number;
  /** F_3D of the surface (eq. 2-1 or 2-4), before the limit to 1.25 × F_2D,krit,min. */
  f3d: number;
}

export interface Sgi3dResult {
  /** The smallest F_3D over the analysed circular surfaces, limited to 1.25 × F_2D,krit,min when the options ask for it. */
  factorOfSafety: number;
  /** Whether the limit took effect: `factorOfSafety` is 1.25 × F_2D,krit,min. */
  capped: boolean;
  /** The smallest F_3D before the limit (that of `critical`). */
  f3dUncapped: number;
  /** F_2D,krit,min: the smallest F_2D of the analysis (non-circular surfaces included). */
  f2dCritical: number;
  /** The surface of the smallest F_3D (before the limit). */
  critical: Sgi3dSurface;
  /** Eq. 2-1 (infinitely overstrong adjacent stability) or 2-4 (finite). */
  equation: "2-1" | "2-4";
  options: { length: number; overstrongF2D: number | null; excludeMaterials: string[]; capF3D: boolean };
  warnings: string[];
}

/** The analysis option: 3D effects after the 2D analysis (AnalysisOptions.sgi3d). */
export interface Sgi3dSettings extends Omit<Sgi3dOptions, "overstrongF2D" | "excludeMaterials"> {
  enabled: boolean;
  /** F_2D,överstark,min (eq. 2-4); null: infinitely overstrong (eq. 2-1). */
  overstrongF2D: number | null;
  /** Materials not counted in the end faces, by name. */
  excludeMaterials: string[];
}
