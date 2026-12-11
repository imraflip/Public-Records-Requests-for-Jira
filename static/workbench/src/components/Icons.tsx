/**
 * Typed icon wrapper strictly re-exporting verified @atlaskit/icon/core/* icons.
 * Core icons accept { label, color, spacing, testId } on a fixed 16px core canvas.
 */
import React from 'react';
import AddIcon from '@atlaskit/icon/core/add';
import AiAgentIcon from '@atlaskit/icon/core/ai-agent';
import ArrowLeftIcon from '@atlaskit/icon/core/arrow-left';
import ArrowRightIcon from '@atlaskit/icon/core/arrow-right';
import CalendarIcon from '@atlaskit/icon/core/calendar';
import CheckMarkIcon from '@atlaskit/icon/core/check-mark';
import ClockIcon from '@atlaskit/icon/core/clock';
import CloseIcon from '@atlaskit/icon/core/close';
import CommentIcon from '@atlaskit/icon/core/comment';
import DeleteIcon from '@atlaskit/icon/core/delete';
import DownloadIcon from '@atlaskit/icon/core/download';
import EditIcon from '@atlaskit/icon/core/edit';
import ErrorIcon from '@atlaskit/icon/core/error';
import EyeOpenIcon from '@atlaskit/icon/core/eye-open';
import FileIcon from '@atlaskit/icon/core/file';
import FilterIcon from '@atlaskit/icon/core/filter';
import InformationIcon from '@atlaskit/icon/core/information';
import LinkExternalIcon from '@atlaskit/icon/core/link-external';
import ListChecklistIcon from '@atlaskit/icon/core/list-checklist';
import LockLockedIcon from '@atlaskit/icon/core/lock-locked';
import LockUnlockedIcon from '@atlaskit/icon/core/lock-unlocked';
import PageIcon from '@atlaskit/icon/core/page';
import PersonIcon from '@atlaskit/icon/core/person';
import PrinterIcon from '@atlaskit/icon/core/printer';
import RefreshIcon from '@atlaskit/icon/core/refresh';
import SearchIcon from '@atlaskit/icon/core/search';
import ShieldIcon from '@atlaskit/icon/core/shield';
import StatusVerifiedIcon from '@atlaskit/icon/core/status-verified';
import SuccessIcon from '@atlaskit/icon/core/success';
import UndoIcon from '@atlaskit/icon/core/undo';
import VideoPauseIcon from '@atlaskit/icon/core/video-pause';
import VideoPlayIcon from '@atlaskit/icon/core/video-play';
import WarningIcon from '@atlaskit/icon/core/warning';

export type PrrIconName =
  | 'add'
  | 'ai-agent'
  | 'arrow-left'
  | 'arrow-right'
  | 'calendar'
  | 'check-mark'
  | 'clock'
  | 'close'
  | 'comment'
  | 'delete'
  | 'download'
  | 'edit'
  | 'error'
  | 'eye-open'
  | 'file'
  | 'filter'
  | 'information'
  | 'link-external'
  | 'list-checklist'
  | 'lock-locked'
  | 'lock-unlocked'
  | 'page'
  | 'person'
  | 'printer'
  | 'refresh'
  | 'search'
  | 'shield'
  | 'status-verified'
  | 'success'
  | 'undo'
  | 'video-pause'
  | 'video-play'
  | 'warning';

export interface PrrIconProps {
  name: PrrIconName;
  label: string;
  spacing?: 'none' | 'spacious';
  testId?: string;
}

const ICON_MAP: Record<PrrIconName, typeof ClockIcon> = {
  add: AddIcon,
  'ai-agent': AiAgentIcon,
  'arrow-left': ArrowLeftIcon,
  'arrow-right': ArrowRightIcon,
  calendar: CalendarIcon,
  'check-mark': CheckMarkIcon,
  clock: ClockIcon,
  close: CloseIcon,
  comment: CommentIcon,
  delete: DeleteIcon,
  download: DownloadIcon,
  edit: EditIcon,
  error: ErrorIcon,
  'eye-open': EyeOpenIcon,
  file: FileIcon,
  filter: FilterIcon,
  information: InformationIcon,
  'link-external': LinkExternalIcon,
  'list-checklist': ListChecklistIcon,
  'lock-locked': LockLockedIcon,
  'lock-unlocked': LockUnlockedIcon,
  page: PageIcon,
  person: PersonIcon,
  printer: PrinterIcon,
  refresh: RefreshIcon,
  search: SearchIcon,
  shield: ShieldIcon,
  'status-verified': StatusVerifiedIcon,
  success: SuccessIcon,
  undo: UndoIcon,
  'video-pause': VideoPauseIcon,
  'video-play': VideoPlayIcon,
  warning: WarningIcon
};

export function PrrIcon({
  name,
  label,
  spacing = 'none',
  testId
}: PrrIconProps): React.ReactElement {
  const Component = ICON_MAP[name];
  return (
    <span className="prr-icon-wrap" aria-hidden={label === '' ? 'true' : undefined}>
      <Component
        label={label}
        color="currentColor"
        spacing={spacing}
        {...(testId ? { testId } : {})}
      />
    </span>
  );
}
