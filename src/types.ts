export interface Batch {
  id: number | string;
  oldId?: string;
  title: string;
  thumbnail: string;
  category?: string;
  tag?: string;
}

export interface UserSession {
  sessionId: string;
  deviceId?: string;
  userId: string;
  loginId: string;
  mobile?: string;
  firstName?: string;
  syncedAt?: string;
  expiresAt?: string;
  rememberMe?: boolean;
}

export interface AuthStatusResponse {
  connectedTo: string;
}

export type MaterialType = 'FOLDER' | 'VIDEO' | 'PDF' | 'NOTES' | 'TEST' | string;

export interface AttachedPdf {
  id: string;
  title: string;
  pdf_link: string;
  sizeBytes?: number;
}

export interface ContentItem {
  id: string;
  parent_id?: string;
  Title?: string;
  title?: string;
  material_type: MaterialType;
  type?: MaterialType;
  thumbnail?: string;
  description?: string;
  event_date?: string;
  date_and_time?: string;
  duration?: string;
  duration_in_secs?: string;
  file_link?: string;
  pdf_link?: string;
  pdf_link2?: string;
  download_link?: string;
  class_pdfs?: AttachedPdf[];
  teacherName?: string;
  sizeBytes?: number;
  course_id?: string;
  live_status?: number | string;
  videos_count?: string | number;
  files_count?: string | number;
  tests_count?: string | number;
}

export interface VideoQuality {
  quality: string;
  url: string;
  player_url?: string;
}

export interface VideoDetails {
  success?: boolean;
  video_id: string;
  course_id: string;
  title: string;
  thumbnail?: string;
  decoded_video_link?: string;
  file_link?: string;
  player_url?: string;
  stream_type?: 'hls' | 'mp4' | 'youtube';
  qualities?: VideoQuality[];
  decoded_pdf_link?: string | null;
  source?: string;
}

export interface BreadcrumbItem {
  id: string;
  title: string;
}

export interface CourseTestItem {
  id: string;
  title: string;
  questions: number;
  marks: number;
  durationMins: number;
  classTitle?: string;
  classId?: string;
}

export interface CourseExtrasResponse {
  live: ContentItem[];
  recent: ContentItem[];
  tests: CourseTestItem[];
}
