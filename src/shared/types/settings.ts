export interface DynamicIslandSettings {
  scale: number;
  fontWeight: number;
  fontFamily: string;
  wordByWord: boolean;
  transition: "bounce" | "smooth";
  playedColor: string;
  unplayedColor: string;
  backgroundColor: string;
  alwaysOnTop: boolean;
  snapCentered: boolean;
  notchFusion: boolean;
  nonOcclusive: boolean;
  doubleLine: boolean;
  showTranslation: boolean;
  useCSSDrag: boolean;
}
