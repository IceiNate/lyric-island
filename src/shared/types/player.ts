export interface Artist {
  id?: string;
  name: string;
}

export interface Album {
  id?: string;
  name: string;
}

export type PlayerState = "playing" | "paused" | "stopped" | "buffering";

export interface Track {
  id: string;
  source: string;
  title: string;
  artists: Artist[];
  album?: Album;
  duration: number;
  cover?: string;
}
