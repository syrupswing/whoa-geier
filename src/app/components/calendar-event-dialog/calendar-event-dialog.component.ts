import { Component, Inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatDialogModule, MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { TextFieldModule } from '@angular/cdk/text-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatIconModule } from '@angular/material/icon';
import { MatRadioModule } from '@angular/material/radio';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatAutocompleteModule } from '@angular/material/autocomplete';
import { MatDatepickerModule } from '@angular/material/datepicker';
import { MatNativeDateModule } from '@angular/material/core';
import { CalendarEvent, CalendarItemKind, RepeatRule } from '../../services/google-calendar.service';
import { ConfirmService } from '../confirm-dialog/confirm-dialog.component';
import { AuthService } from '../../services/auth.service';
import { TimeFieldComponent } from '../time-field/time-field.component';
import { nextDayIso } from '../../services/app-calendar-event.service';
import { PlaceSuggestService, PlaceSuggestion } from '../../services/place-suggest.service';

export type AppCalendarEventFormResult = Omit<CalendarEvent, 'id' | 'source'>;

export type CalendarEventDialogResult =
  | { action: 'save'; event: AppCalendarEventFormResult }
  | { action: 'delete' };

export interface CalendarEventDialogData {
  mode: 'add' | 'edit';
  /** Required for 'edit' — the app-native item being edited, used to pre-fill the form. */
  event?: CalendarEvent;
  /** Pre-fills the date on add — typically whatever day the calendar widget is currently showing. */
  defaultDate?: Date;
  /** An existing backlog task being put on the schedule: changes the heading and the confirm button's wording. */
  scheduling?: boolean;
  /** Pre-fills an add from something that already exists, such as a backlog task being scheduled. */
  prefill?: { title: string; description?: string; itemKind?: CalendarItemKind; scope?: 'private' | 'family' };
}

type Scope = 'private' | 'family';
type RepeatUnit = RepeatRule['unit'];

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Add/edit form for app-native calendar items (stored in Firestore, merged alongside Google
 * Calendar events since this app only has read access there). An item is either an Event
 * (timing only) or a Task (can be completed). Both can be all-day (the default) or have a time of
 * day (a point in time); events can also have a duration and span several days. Both can repeat,
 * and both are private to their creator (the default) or shared with the family.
 */
@Component({
  selector: 'app-calendar-event-dialog',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatDialogModule,
    MatFormFieldModule,
    MatInputModule,
    TextFieldModule,
    MatButtonModule,
    MatButtonToggleModule,
    MatIconModule,
    MatRadioModule,
    MatCheckboxModule,
    MatSelectModule,
    MatAutocompleteModule,
    MatDatepickerModule,
    MatNativeDateModule,
    TimeFieldComponent
  ],
  template: `
    <h2 mat-dialog-title>
      <mat-icon>{{ formData.itemKind === 'task' ? 'task_alt' : 'event' }}</mat-icon>
      {{ data.scheduling ? 'Add item to schedule' : data.mode === 'add' ? 'Add item' : 'Edit item' }}
    </h2>

    <mat-dialog-content>
      <div class="dialog-form">
        <div class="form-group">
        <div class="kind-row">
          <mat-button-toggle-group
            class="item-kind-toggle"
            name="itemKind"
            [ngModel]="formData.itemKind"
            (ngModelChange)="onItemKindChange($event)"
            aria-label="Item type">
            <mat-button-toggle value="event">Event</mat-button-toggle>
            <mat-button-toggle value="task">Task</mat-button-toggle>
          </mat-button-toggle-group>
          <!-- Not item types here: these open a new event in Google Calendar / Outlook (prefilled
               from this form), so it's created at that source instead of in the app. The dialog closes
               with the click, since there's nothing left to do here; the link still opens as usual. -->
          <ng-container *ngIf="data.mode === 'add'">
            <a class="external-btn" [href]="googleEventUrl()" target="_blank" rel="noopener" (click)="onCancel()">Google<mat-icon>open_in_new</mat-icon></a>
            <a class="external-btn" [href]="outlookEventUrl()" target="_blank" rel="noopener" (click)="onCancel()">Outlook<mat-icon>open_in_new</mat-icon></a>
          </ng-container>
        </div>
        <p class="kind-hint" *ngIf="formData.itemKind === 'task'">
          A task can be checked off. It can be all day or at a specific time.
        </p>

        <mat-form-field appearance="outline" subscriptSizing="dynamic" class="full-width title-field">
          <mat-label>Title</mat-label>
          <input
            matInput
            name="title"
            [(ngModel)]="formData.title"
            [placeholder]="formData.itemKind === 'task' ? 'e.g., Renew car registration' : 'e.g., Dentist appointment'"
            required>
        </mat-form-field>

        <div class="chip-row" *ngIf="!locationShown()">
          <button mat-stroked-button type="button" (click)="showLocation = true">
            <mat-icon>location_on</mat-icon>
            Add location
          </button>
        </div>

        <mat-form-field appearance="outline" subscriptSizing="dynamic" class="full-width" *ngIf="locationShown()">
          <mat-label>Location</mat-label>
          <mat-icon matPrefix>location_on</mat-icon>
          <input
            matInput
            name="location"
            autocomplete="off"
            placeholder="Search for a place or address"
            [(ngModel)]="formData.location"
            (ngModelChange)="onLocationInput($event)"
            [matAutocomplete]="locationAuto">
          <mat-autocomplete #locationAuto="matAutocomplete" (optionSelected)="onLocationPicked($event.option.value)">
            <mat-option *ngFor="let s of locationSuggestions" [value]="s.text">
              <span class="place-main">{{ s.main }}</span>
              <span class="place-secondary" *ngIf="s.secondary">{{ s.secondary }}</span>
            </mat-option>
          </mat-autocomplete>
          <mat-hint class="place-unavailable" *ngIf="locationLookupFailed">Address suggestions unavailable — you can still type the location.</mat-hint>
        </mat-form-field>

        <mat-form-field appearance="outline" subscriptSizing="dynamic" class="full-width">
          <mat-label>Notes</mat-label>
          <textarea
            matInput
            name="description"
            rows="3"
            cdkTextareaAutosize
            cdkAutosizeMinRows="3"
            cdkAutosizeMaxRows="10"
            placeholder="Details, links, things to remember"
            [(ngModel)]="formData.description"></textarea>
        </mat-form-field>
        </div>

        <div class="form-group">
        <mat-form-field appearance="outline" subscriptSizing="dynamic" class="full-width">
          <mat-label>{{ formData.multiDay ? 'Start date' : 'Date' }}</mat-label>
          <input matInput [matDatepicker]="datePicker" name="startDate" [(ngModel)]="formData.startDate" (dateChange)="onStartDateChange()" required>
          <mat-datepicker-toggle matIconSuffix [for]="datePicker"></mat-datepicker-toggle>
          <mat-datepicker #datePicker></mat-datepicker>
        </mat-form-field>

        <!-- With a start and end time on a multi-day item, the end date moves down between the two times. -->
        <ng-container *ngIf="formData.multiDay && !endDateBetweenTimes()">
          <ng-container *ngTemplateOutlet="endDateField"></ng-container>
        </ng-container>

        <div class="chip-row" *ngIf="!formData.hasTime || (!formData.multiDay && formData.itemKind === 'event')">
          <button mat-stroked-button type="button" *ngIf="!formData.hasTime" (click)="setHasTime(true)">
            <mat-icon>schedule</mat-icon>
            Time of day
          </button>
          <button mat-stroked-button type="button" *ngIf="!formData.multiDay && formData.itemKind === 'event'" (click)="setMultiDay(true)">
            <mat-icon>date_range</mat-icon>
            Multi-day
          </button>
        </div>

        <ng-container *ngIf="formData.hasTime">
          <div class="field-with-action">
            <app-time-field
              [label]="formData.hasDuration ? 'Start time' : 'Time of day'"
              [value]="formData.startTime"
              (valueChange)="onStartTimeChange($event)"></app-time-field>
            <button mat-button type="button" class="remove-action" (click)="setHasTime(false)">
              <mat-icon class="icon-remove">cancel</mat-icon>
              Cancel time-specificity
            </button>
          </div>
          <mat-checkbox class="approx-check" name="startApproximate" *ngIf="formData.hasDuration" [(ngModel)]="formData.startApproximate">~ Approximate time</mat-checkbox>

          <ng-container *ngIf="endDateBetweenTimes()">
            <ng-container *ngTemplateOutlet="endDateField"></ng-container>
          </ng-container>

          <ng-container *ngIf="formData.itemKind === 'event'">
            <div class="field-with-action" *ngIf="formData.hasDuration; else addDuration">
              <app-time-field
                label="End time"
                [value]="formData.endTime"
                (valueChange)="formData.endTime = $event"></app-time-field>
              <button mat-button type="button" class="remove-action" (click)="setHasDuration(false)">
                <mat-icon class="icon-remove">cancel</mat-icon>
                Cancel duration
              </button>
            </div>
            <mat-checkbox class="approx-check" name="endApproximate" *ngIf="formData.hasDuration" [(ngModel)]="formData.endApproximate">~ Approximate time</mat-checkbox>
            <ng-template #addDuration>
              <div class="chip-row">
                <button mat-button type="button" class="add-action" (click)="setHasDuration(true)">
                  <mat-icon class="icon-add">add_circle</mat-icon>
                  Add duration
                </button>
              </div>
            </ng-template>
          </ng-container>
        </ng-container>

        <ng-template #endDateField>
        <div class="field-with-action">
          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>End date</mat-label>
            <input matInput [matDatepicker]="endPicker" name="endDate" [(ngModel)]="formData.endDate" [min]="formData.startDate" required>
            <mat-datepicker-toggle matIconSuffix [for]="endPicker"></mat-datepicker-toggle>
            <mat-datepicker #endPicker></mat-datepicker>
          </mat-form-field>
          <button mat-button type="button" class="remove-action" (click)="setMultiDay(false)">
            <mat-icon class="icon-remove">cancel</mat-icon>
            Cancel multi-day
          </button>
        </div>
        </ng-template>
        </div>

        <div class="form-group">
        <mat-checkbox name="repeats" [(ngModel)]="formData.repeats"><span class="scope-label"><mat-icon>event_repeat</mat-icon>Repeats</span></mat-checkbox>
        <ng-container *ngIf="formData.repeats">
          <div class="time-row repeat-row">
            <span class="repeat-label">Every</span>
            <mat-form-field appearance="outline" subscriptSizing="dynamic" class="repeat-interval">
              <mat-label>Number</mat-label>
              <input matInput type="number" min="1" step="1" name="repeatInterval" [(ngModel)]="formData.repeatInterval">
            </mat-form-field>
            <mat-form-field appearance="outline" subscriptSizing="dynamic">
              <mat-label>Unit</mat-label>
              <mat-select name="repeatUnit" [(ngModel)]="formData.repeatUnit">
                <mat-option value="day">{{ formData.repeatInterval == 1 ? 'day' : 'days' }}</mat-option>
                <mat-option value="week">{{ formData.repeatInterval == 1 ? 'week' : 'weeks' }}</mat-option>
                <mat-option value="month">{{ formData.repeatInterval == 1 ? 'month' : 'months' }}</mat-option>
              </mat-select>
            </mat-form-field>
          </div>
          <ng-container *ngIf="formData.itemKind === 'task'">
            <!-- Only an all-day task can float; a timed one always sits on its specific day. -->
            <mat-radio-group class="kind-group" name="repeatMode" *ngIf="!formData.hasTime" [(ngModel)]="formData.repeatMode">
              <mat-radio-button value="schedule">{{ specificDayLabel() }}</mat-radio-button>
              <mat-radio-button value="rolling">Not on specific day</mat-radio-button>
            </mat-radio-group>
            <mat-checkbox name="obsoleteIfMissed" *ngIf="formData.hasTime || formData.repeatMode === 'schedule'" [(ngModel)]="formData.obsoleteIfMissed">
              Obsolete if not completed same day (wouldn't carry over)
            </mat-checkbox>
          </ng-container>
          <p class="kind-hint">{{ repeatSummary() }}</p>
        </ng-container>
        </div>

        <!-- A one-off task only: a repeating one has no single date it's crucially due by. -->
        <div class="form-group" *ngIf="formData.itemKind === 'task' && !formData.repeats">
          <button mat-stroked-button type="button" *ngIf="!formData.hardDeadline" (click)="addHardDeadline()">
            <mat-icon>flag</mat-icon>
            Add hard deadline
          </button>
          <div class="field-with-action" *ngIf="formData.hardDeadline">
            <mat-form-field appearance="outline" subscriptSizing="dynamic" class="full-width">
              <mat-label>Hard deadline</mat-label>
              <input matInput [matDatepicker]="deadlinePicker" name="hardDeadline" [(ngModel)]="formData.hardDeadline" required>
              <mat-datepicker-toggle matIconSuffix [for]="deadlinePicker"></mat-datepicker-toggle>
              <mat-datepicker #deadlinePicker></mat-datepicker>
            </mat-form-field>
            <button mat-button type="button" class="remove-action" (click)="formData.hardDeadline = null">
              <mat-icon class="icon-remove">cancel</mat-icon>
              Remove deadline
            </button>
          </div>
        </div>

        <div class="form-group">
          <button mat-stroked-button type="button" *ngIf="formData.pushAlertTime === null; else alertField" (click)="addNotification()">
            <mat-icon>notifications</mat-icon>
            Add notification
          </button>
          <ng-template #alertField>
            <div class="alert-summary" *ngIf="!editingAlert; else alertTimeEditor">
              <mat-icon>notifications_active</mat-icon>
              <span class="alert-summary-text">Push alert set for <strong>{{ formatTimeValue(alertTimeValue()) }}</strong></span>
              <button mat-icon-button type="button" (click)="editAlertTime()" aria-label="Edit alert time">
                <mat-icon>edit</mat-icon>
              </button>
              <button mat-button type="button" class="remove-action" (click)="removeNotification()">
                <mat-icon class="icon-remove">cancel</mat-icon>
                Remove notification
              </button>
            </div>
            <ng-template #alertTimeEditor>
            <div class="field-with-action">
              <app-time-field
                [label]="formData.itemKind === 'task' ? 'Push alert if not complete by' : 'Push alert at'"
                [value]="formData.pushAlertTime!"
                (valueChange)="formData.pushAlertTime = $event"></app-time-field>
              <button mat-icon-button type="button" class="confirm-alert" (click)="confirmAlertTime()" aria-label="Confirm alert time">
                <mat-icon>check</mat-icon>
              </button>
              <button mat-button type="button" class="remove-action" (click)="removeNotification()">
                <mat-icon class="icon-remove">cancel</mat-icon>
                Remove notification
              </button>
            </div>
            </ng-template>
            <p class="kind-hint">
              {{ formData.scope === 'private' ? 'Only you are' : 'Whole family is' }} alerted {{ formData.itemKind === 'task' ? 'if not checked off by this time.' : 'at this time.' }}
            </p>
          </ng-template>
        </div>

        <div class="form-group">
        <mat-radio-group class="kind-group" name="scope" [(ngModel)]="formData.scope" [disabled]="!canChangeScope()">
          <mat-radio-button value="private"><span class="scope-label"><mat-icon>lock_person</mat-icon>Private</span></mat-radio-button>
          <mat-radio-button value="family"><span class="scope-label"><mat-icon>family_restroom</mat-icon>Shared with family</span></mat-radio-button>
        </mat-radio-group>
        <p class="kind-hint">
          {{ !canChangeScope()
            ? 'Only the person who created this can change who sees it.'
            : formData.scope === 'private'
              ? 'Only you will see this item.'
              : 'Everyone in the family will see this item.' }}
        </p>
        </div>
      </div>
    </mat-dialog-content>

    <mat-dialog-actions class="dialog-actions">
      <button mat-button color="warn" *ngIf="data.mode === 'edit'" (click)="onDelete()">
        <mat-icon>delete</mat-icon>
        Delete
      </button>
      <span class="dialog-actions-spacer"></span>
      <button mat-button (click)="onCancel()">Cancel</button>
      <button
        mat-raised-button
        color="primary"
        (click)="onSave()"
        [disabled]="!isValid()">
        <mat-icon>{{ data.scheduling ? 'check' : data.mode === 'add' ? 'add' : 'save' }}</mat-icon>
        {{ data.scheduling ? 'Confirm' : data.mode === 'add' ? 'Add item' : 'Save Changes' }}
      </button>
    </mat-dialog-actions>
  `,
  styles: [`
    .dialog-form {
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-width: 400px;
      max-width: 100%;
      box-sizing: border-box;
      padding: 6px 0;

      /* Compact: shorter inputs and dense buttons/checkboxes throughout the form. */
      --mat-form-field-container-height: 40px;
      --mat-form-field-container-vertical-padding: 8px;
      --mdc-text-button-container-height: 40px;
      --mdc-outlined-button-container-height: 40px;
      --mdc-checkbox-state-layer-size: 32px;

      // Small screens: no fixed minimum — the dialog is already narrower than 400px there, and a
      // minimum wider than its content area is what pushed the form past the screen edge.
      @media (max-width: 600px) {
        min-width: 0;
      }
    }

    .full-width {
      width: 100%;
    }

    .place-main {
      margin-right: 8px;
    }

    .place-unavailable {
      color: var(--color-text-secondary);
    }

    .place-secondary {
      font-size: 0.8rem;
      color: var(--color-text-secondary);
    }

    .title-field {
      margin-bottom: 8px;
    }

    // One connected button bar: the Event/Task toggle plus the Google/Outlook links, sharing a
    // single outline and rounded ends, with a divider between each segment.
    .kind-row {
      --kind-bar-border: var(--mat-standard-button-toggle-divider-color, rgba(0, 0, 0, 0.12));
      display: inline-flex;
      align-items: stretch;
      align-self: flex-start;
      border: 1px solid var(--kind-bar-border);
      border-radius: 4px;
      overflow: hidden;
      max-width: 100%;

      // Narrow screens: the one joined bar comes apart into separate outlined buttons that wrap
      // onto a second line, instead of squeezing together.
      @media (max-width: 480px) {
        display: flex;
        flex-wrap: wrap;
        align-self: stretch;
        gap: 8px;
        border: 0;
        overflow: visible;

        .item-kind-toggle,
        .external-btn {
          border: 1px solid var(--kind-bar-border);
          border-radius: 4px;
          overflow: hidden;
        }
      }
    }

    .item-kind-toggle {
      border: 0;
      border-radius: 0;
    }

    .external-btn {
      display: inline-flex;
      align-items: center;
      padding: 0 12px;
      border-left: 1px solid var(--kind-bar-border);
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      // The same type and colors the Event/Task toggles use.
      color: var(--mat-standard-button-toggle-text-color);
      background-color: var(--mat-standard-button-toggle-background-color);
      font-family: var(--mat-standard-button-toggle-label-text-font);
      font-size: var(--mat-standard-button-toggle-label-text-size);
      line-height: var(--mat-standard-button-toggle-height);
      font-weight: var(--mat-standard-button-toggle-label-text-weight);
      letter-spacing: var(--mat-standard-button-toggle-label-text-tracking);

      &:hover {
        background: rgba(0, 0, 0, 0.04);
      }

      mat-icon {
        margin-left: 4px;
        font-size: 16px;
        width: 16px;
        height: 16px;
        line-height: 16px;
      }
    }

    .kind-group {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }

    .kind-hint {
      margin: -4px 0 0;
      font-size: 0.8rem;
      color: var(--color-text-secondary);
    }

    .time-row {
      display: flex;
      align-items: center;
      gap: 8px;

      mat-form-field {
        flex: 1;
        min-width: 0;
      }
    }

    // A field with a button beside it (e.g. a time + "Cancel time-specificity"): when the row is
    // too narrow, the button drops below the field instead of squeezing or overflowing it.
    .field-with-action {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: 8px;

      mat-form-field,
      app-time-field {
        flex: 1 1 180px;
        min-width: 0;
      }

      .remove-action {
        flex: none;
      }
    }

    .confirm-alert {
      flex: none;
      background: color-mix(in srgb, var(--color-aura-sage, #4a8a50) 14%, transparent);

      mat-icon { color: var(--color-aura-sage, #4a8a50); }
    }

    // Fields that belong together sit on a softly shaded, rounded panel.
    .form-group {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px;
      border-radius: 12px;
      background: rgba(61, 53, 80, 0.04);
    }

    .alert-summary {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;

      .alert-summary-text { flex: 1 1 auto; min-width: 0; }
      .remove-action { flex: none; }
    }

    .chip-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .approx-check {
      margin: -10px 0 0;
      font-size: 0.85rem;
    }

    .icon-remove {
      color: #d32f2f;
    }

    .icon-add {
      color: #2e7d32;
    }

    .scope-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;

      mat-icon {
        font-size: 20px;
        width: 20px;
        height: 20px;
      }
    }

    .repeat-row {
      .repeat-label {
        padding-bottom: 0;
      }

      .repeat-interval {
        flex: 0 0 96px;
      }
    }

    .dialog-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
      width: 100%;
    }

    .dialog-actions-spacer {
      flex: 1;
    }

    h2[mat-dialog-title] {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 12px 12px 0 16px;

      mat-icon {
        color: var(--color-primary);
      }
    }
  `]
})
export class CalendarEventDialogComponent {
  formData: {
    itemKind: CalendarItemKind;
    title: string;
    /** Free text; the autocomplete just fills it with a full address. */
    location: string;
    /** Free-text notes; line breaks are kept. */
    description: string;
    /** Off = all day. On without a duration = a point in time. */
    hasTime: boolean;
    hasDuration: boolean;
    multiDay: boolean;
    startDate: Date;
    endDate: Date;
    startTime: string;
    endTime: string;
    startApproximate: boolean;
    endApproximate: boolean;
    repeats: boolean;
    repeatInterval: number;
    repeatUnit: RepeatUnit;
    /** All-day tasks only: what a missed occurrence does (see RepeatRule.mode). */
    repeatMode: 'schedule' | 'rolling';
    /** Tasks on a specific day: a missed occurrence is dropped instead of carrying forward until done. */
    obsoleteIfMissed: boolean;
    scope: Scope;
    /** One-off tasks only: the day it must be done by, or null for none. */
    hardDeadline: Date | null;
    /** "HH:mm" for a task's not-done-yet push alert, or null for none. */
    pushAlertTime: string | null;
    /** Timed items only: the alert fires at the item's start time, following it if it changes, until the user picks its own time. */
    alertSameAsEvent: boolean;
  };

  constructor(
    public dialogRef: MatDialogRef<CalendarEventDialogComponent>,
    @Inject(MAT_DIALOG_DATA) public data: CalendarEventDialogData,
    private authService: AuthService,
    private confirmService: ConfirmService,
    private placeSuggest: PlaceSuggestService
  ) {
    const event = data.event;
    if (event) {
      const isAllDay = !!event.start.date && !event.start.dateTime;
      const startDate = event.start.dateTime ? new Date(event.start.dateTime) : this.parseIsoDate(event.start.date!);
      let endDate = startDate;
      if (event.end.dateTime) {
        endDate = new Date(event.end.dateTime);
      } else if (event.end.date) {
        // An all-day end.date is exclusive (the day after the last day).
        endDate = this.parseIsoDate(event.end.date);
        endDate.setDate(endDate.getDate() - 1);
        if (endDate < startDate) endDate = startDate;
      }
      this.formData = {
        itemKind: event.kind ?? 'event',
        title: event.summary,
        location: event.location ?? '',
        description: event.description ?? '',
        hasTime: !isAllDay,
        hasDuration: !isAllDay && !event.isPointInTime,
        multiDay: this.dateOnly(endDate) > this.dateOnly(startDate),
        startDate: this.dateOnly(startDate),
        endDate: this.dateOnly(endDate),
        startTime: event.start.dateTime ? this.toTimeValue(startDate) : '09:00',
        endTime: event.end.dateTime ? this.toTimeValue(endDate) : '10:00',
        startApproximate: !!event.startApproximate,
        endApproximate: !!event.endApproximate,
        repeats: !!event.repeat,
        repeatInterval: event.repeat?.interval ?? 1,
        repeatUnit: event.repeat?.unit ?? 'week',
        repeatMode: event.repeat?.mode ?? (event.kind === 'task' && !event.start.dateTime ? 'rolling' : 'schedule'),
        obsoleteIfMissed: !event.repeat?.carryOver,
        scope: event.isPrivate ? 'private' : 'family',
        hardDeadline: event.hardDeadline ? this.parseIsoDate(event.hardDeadline) : null,
        pushAlertTime: event.pushAlertTime ?? null,
        alertSameAsEvent: !isAllDay && !!event.pushAlertTime && event.pushAlertTime === this.toTimeValue(startDate)
      };
    } else {
      const day = this.dateOnly(data.defaultDate || new Date());
      this.formData = {
        itemKind: 'event',
        title: '',
        location: '',
        description: '',
        // All day on the day being viewed, private to the creator, unless the user says otherwise.
        hasTime: false,
        hasDuration: false,
        multiDay: false,
        startDate: day,
        endDate: day,
        startTime: '09:00',
        endTime: '10:00',
        startApproximate: false,
        endApproximate: false,
        repeats: false,
        repeatInterval: 1,
        repeatUnit: 'week',
        repeatMode: 'schedule',
        obsoleteIfMissed: false,
        scope: 'private',
        hardDeadline: null,
        pushAlertTime: null,
        alertSameAsEvent: false
      };
      const prefill = data.prefill;
      if (prefill) {
        this.formData.title = prefill.title;
        if (prefill.description) this.formData.description = prefill.description;
        if (prefill.itemKind) this.formData.itemKind = prefill.itemKind;
        if (prefill.scope) this.formData.scope = prefill.scope;
      }
    }
  }

  locationSuggestions: PlaceSuggestion[] = [];
  locationLookupFailed = false;
  private suggestTimer: ReturnType<typeof setTimeout> | undefined;

  /** Looks up suggestions once typing pauses, ignoring answers that arrive after the text has moved on. */
  onLocationInput(text: string): void {
    clearTimeout(this.suggestTimer);
    this.suggestTimer = setTimeout(async () => {
      const { suggestions, failed } = await this.placeSuggest.suggest(text ?? '');
      if (text !== this.formData.location) return;
      this.locationSuggestions = suggestions;
      this.locationLookupFailed = failed;
    }, 300);
  }

  onLocationPicked(text: string): void {
    clearTimeout(this.suggestTimer);
    this.locationSuggestions = [];
    this.locationLookupFailed = false;
    this.placeSuggest.endSession();
    this.formData.location = text;
  }

  /** A timed item's alert starts out as "same time as event"; an all-day item's at 6:00 PM. Either can be changed. */
  addNotification(): void {
    const f = this.formData;
    f.alertSameAsEvent = f.hasTime;
    f.pushAlertTime = f.hasTime && f.startTime ? f.startTime : '18:00';
  }

  /** "14:00" as "2:00 pm". */
  formatTimeValue(value: string): string {
    const [h, m] = value.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return value;
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
  }

  /** Whether the alert's time picker is open, rather than just its time shown. */
  editingAlert = false;

  /** The "HH:mm" the alert will fire at. */
  alertTimeValue(): string {
    const f = this.formData;
    return (f.alertSameAsEvent && f.hasTime ? f.startTime : f.pushAlertTime) ?? '';
  }

  /** Opens the time picker, starting at the alert's current time. */
  editAlertTime(): void {
    const f = this.formData;
    f.pushAlertTime = this.alertTimeValue();
    f.alertSameAsEvent = false;
    this.editingAlert = true;
  }

  /** Keeps the picked time and closes the picker; landing on the event's own time makes it follow the event again. */
  confirmAlertTime(): void {
    const f = this.formData;
    f.alertSameAsEvent = f.hasTime && f.pushAlertTime === f.startTime;
    this.editingAlert = false;
  }

  removeNotification(): void {
    this.formData.pushAlertTime = null;
    this.formData.alertSameAsEvent = false;
    this.editingAlert = false;
  }

  /**
   * Who sees an item is fixed to its creator's account, so only the creator can flip it —
   * anyone else switching a shared item to private would lock themselves out of it.
   */
  canChangeScope(): boolean {
    if (this.data.mode === 'add') return true;
    const creator = this.data.event?.createdByUid;
    return !creator || creator === this.authService.currentUser()?.uid;
  }

  onItemKindChange(kind: CalendarItemKind): void {
    this.formData.itemKind = kind;
    // Tasks have no duration or multi-day span, so drop them rather than keep hidden state.
    if (kind === 'task') {
      this.formData.hasDuration = false;
      this.setMultiDay(false);
    }
  }

  endDateBetweenTimes(): boolean {
    const f = this.formData;
    return f.multiDay && f.hasTime && f.hasDuration;
  }

  setHasTime(on: boolean): void {
    const f = this.formData;
    f.hasTime = on;
    if (on) {
      f.hasDuration = f.itemKind === 'event';
      if (f.hasDuration) this.setEndOneHourAfterStart();
    } else {
      f.hasDuration = false;
      // "Same time as event" has no time to follow on an all-day item, so it becomes the all-day default.
      if (f.alertSameAsEvent) {
        f.alertSameAsEvent = false;
        f.pushAlertTime = '18:00';
      }
    }
  }

  setHasDuration(on: boolean): void {
    this.formData.hasDuration = on;
    if (on) this.setEndOneHourAfterStart();
  }

  setMultiDay(on: boolean): void {
    const f = this.formData;
    f.multiDay = on;
    if (on) {
      if (f.endDate <= f.startDate) f.endDate = this.addDays(f.startDate, 1);
    } else {
      f.endDate = f.startDate;
    }
  }

  onStartTimeChange(value: string): void {
    this.formData.startTime = value;
    if (this.formData.hasDuration) this.setEndOneHourAfterStart();
  }

  onStartDateChange(): void {
    const f = this.formData;
    if (!f.startDate) return;
    // Keep the end from landing before the start when the start moves later.
    if (!f.multiDay || f.endDate < f.startDate) {
      f.endDate = f.startDate;
    }
  }

  /** The end time follows the start (one hour later); running past midnight makes the item multi-day. */
  private setEndOneHourAfterStart(): void {
    const f = this.formData;
    if (!f.startDate || !f.startTime) return;
    const end = new Date(this.combine(f.startDate, f.startTime).getTime() + 60 * 60 * 1000);
    f.endTime = this.toTimeValue(end);
    if (!f.multiDay) {
      f.endDate = f.startDate;
      if (this.dateOnly(end) > f.startDate) {
        f.multiDay = true;
        f.endDate = this.dateOnly(end);
      }
    }
  }

  /** e.g. "Repeats every week on Tuesday" — the weekday/day-of-month comes from the start date. */
  repeatSummary(): string {
    const { repeatInterval, repeatUnit, startDate } = this.formData;
    const n = Number(repeatInterval);
    if (!startDate || !n || n < 1) return '';
    const every = n === 1 ? `every ${repeatUnit}` : `every ${n} ${repeatUnit}s`;
    if (this.isRollingTask()) return `Repeats ${every}, counted from when it's completed.`;
    if (repeatUnit === 'week') return `Repeats ${every} on ${WEEKDAY_NAMES[startDate.getDay()]}.`;
    if (repeatUnit === 'month') return `Repeats ${every} on the ${this.ordinal(startDate.getDate())}.`;
    return `Repeats ${every}.`;
  }

  /** 1 → "1st", 22 → "22nd", 13 → "13th". */
  private ordinal(n: number): string {
    const rem100 = n % 100;
    const suffix = rem100 >= 11 && rem100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
    return `${n}${suffix}`;
  }

  /** "Specific day of the week" / "…of the month", following the repeat unit. */
  specificDayLabel(): string {
    const unit = this.formData.repeatUnit;
    return unit === 'day' ? 'Specific day' : `Specific day of the ${unit}`;
  }

  /** An all-day task set to stay until done and then restart its interval from completion. */
  isRollingTask(): boolean {
    const f = this.formData;
    return f.itemKind === 'task' && !f.hasTime && f.repeatMode === 'rolling';
  }

  /** The repeat rule to save. Only tasks record carry-over, and only an all-day task a mode — a timed task is always on its specific day, and events always drop a missed one. */
  private buildRepeatRule(): RepeatRule {
    const f = this.formData;
    const rule: RepeatRule = { unit: f.repeatUnit, interval: Number(f.repeatInterval) };
    if (f.itemKind === 'task') {
      // A timed task is always on its specific day, so it has no mode of its own.
      if (!f.hasTime) rule.mode = f.repeatMode;
      if ((f.hasTime || f.repeatMode === 'schedule') && !f.obsoleteIfMissed) rule.carryOver = true;
    }
    return rule;
  }

  isValid(): boolean {
    const f = this.formData;
    if (!f.title.trim() || !f.startDate) return false;
    if (f.repeats && !(Number.isInteger(Number(f.repeatInterval)) && Number(f.repeatInterval) >= 1)) return false;
    if (f.multiDay && (!f.endDate || f.endDate < f.startDate)) return false;
    if (!f.hasTime) return true;
    if (!f.startTime) return false;
    if (!f.hasDuration) return true;
    if (!f.endTime) return false;
    return this.combine(f.multiDay ? f.endDate : f.startDate, f.endTime) > this.combine(f.startDate, f.startTime);
  }

  onCancel(): void {
    this.dialogRef.close();
  }

  onSave(): void {
    if (!this.isValid()) return;
    const result: CalendarEventDialogResult = { action: 'save', event: this.buildResult() };
    this.dialogRef.close(result);
  }

  async onDelete(): Promise<void> {
    const kind = this.formData.itemKind === 'task' ? 'task' : 'event';
    const confirmed = await this.confirmService.confirm({
      title: `Delete this ${kind}?`,
      message: `"${this.formData.title || 'Untitled'}" will be removed${this.formData.repeats ? ', along with all its repeats' : ''}.`,
      destructive: true
    });
    if (!confirmed) return;
    const result: CalendarEventDialogResult = { action: 'delete' };
    this.dialogRef.close(result);
  }

  private dateOnly(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  private addDays(d: Date, days: number): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
  }

  private parseIsoDate(iso: string): Date {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  private toIsoDate(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  private toTimeValue(d: Date): string {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  /** The form's date/time as a range for another calendar's "new event" page. */
  private externalEventRange(): { allDay: boolean; start: Date; end: Date } {
    const f = this.formData;
    if (!f.hasTime) {
      // An all-day end is exclusive (the day after the last day), like Google Calendar's.
      return { allDay: true, start: f.startDate, end: this.addDays(f.multiDay ? f.endDate : f.startDate, 1) };
    }
    const start = this.combine(f.startDate, f.startTime);
    const end = f.hasDuration
      ? this.combine(f.multiDay ? f.endDate : f.startDate, f.endTime)
      : new Date(start.getTime() + 60 * 60 * 1000);
    return { allDay: false, start, end };
  }

  /** The trimmed location, or ''. */
  private eventLocation(): string {
    return this.formData.location.trim();
  }

  /** Set once a task's "Add location" button is pressed; an event always shows the field. */
  showLocation = false;

  locationShown(): boolean {
    return this.formData.itemKind === 'event' || this.showLocation || !!this.formData.location;
  }

  /** Opens Google Calendar's new-event form, prefilled with this form's title and date/time. */
  googleEventUrl(): string {
    const { allDay, start, end } = this.externalEventRange();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ymd = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    const stamp = (d: Date) => `${ymd(d)}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
    const params = new URLSearchParams({
      action: 'TEMPLATE',
      text: this.formData.title.trim(),
      dates: allDay ? `${ymd(start)}/${ymd(end)}` : `${stamp(start)}/${stamp(end)}`
    });
    const location = this.eventLocation();
    if (location) params.set('location', location);
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
  }

  /** Opens Outlook's new-event form, prefilled with this form's title and date/time. */
  outlookEventUrl(): string {
    const { allDay, start, end } = this.externalEventRange();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const stamp = (d: Date) => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
    const params = new URLSearchParams({
      path: '/calendar/action/compose',
      rru: 'addevent',
      subject: this.formData.title.trim(),
      startdt: allDay ? ymd(start) : stamp(start),
      enddt: allDay ? ymd(end) : stamp(end),
      allday: String(allDay)
    });
    const location = this.eventLocation();
    if (location) params.set('location', location);
    return `https://outlook.office.com/calendar/0/deeplink/compose?${params.toString()}`;
  }

  /** Starts the hard deadline on the task's own day, for the user to move. */
  addHardDeadline(): void {
    this.formData.hardDeadline = this.formData.startDate;
  }

  /** A local date plus an "HH:mm" time → a Date. */
  private combine(date: Date, time: string): Date {
    const [h, m] = time.split(':').map(Number);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m, 0);
  }

  private buildResult(): AppCalendarEventFormResult {
    const f = this.formData;
    const summary = f.title.trim();
    const isEdit = this.data.mode === 'edit';

    let result: AppCalendarEventFormResult;
    if (!f.hasTime) {
      const date = this.toIsoDate(f.startDate);
      const lastDate = f.multiDay ? this.toIsoDate(f.endDate) : date;
      // end.date is exclusive (the day after the last day), like Google Calendar.
      result = { summary, start: { date }, end: { date: nextDayIso(lastDate) } };
    } else {
      const startIso = this.combine(f.startDate, f.startTime).toISOString();
      if (!f.hasDuration) {
        result = { summary, start: { dateTime: startIso }, end: { dateTime: startIso } };
      } else {
        const endIso = this.combine(f.multiDay ? f.endDate : f.startDate, f.endTime).toISOString();
        result = { summary, start: { dateTime: startIso }, end: { dateTime: endIso } };
      }
    }

    result.kind = f.itemKind;
    // Always written (true or false) so every item states its visibility explicitly.
    result.isPrivate = f.scope === 'private';

    // Editing must explicitly clear a field that's no longer set, not just omit it —
    // Firestore's partial update only touches keys present in the payload, and assigning
    // `undefined` here becomes a real field delete (see FirestoreService.updateDocument).
    // Adding has nothing to clear yet, and Firestore's create path rejects literal
    // `undefined` values outright, so a falsy field is simply left off the new document.
    const location = this.eventLocation();
    const description = f.description.trim();
    this.setOptionalField(result, 'description', description, !!description, isEdit);
    this.setOptionalField(result, 'location', location, !!location, isEdit);
    this.setOptionalField(result, 'isPointInTime', true, f.hasTime && !f.hasDuration, isEdit);
    this.setOptionalField(result, 'startApproximate', true, f.hasTime && f.hasDuration && f.startApproximate, isEdit);
    this.setOptionalField(result, 'endApproximate', true, f.hasTime && f.hasDuration && f.endApproximate, isEdit);
    const hardDeadline = f.itemKind === 'task' && !f.repeats && f.hardDeadline ? this.toIsoDate(f.hardDeadline) : '';
    this.setOptionalField(result, 'hardDeadline', hardDeadline, !!hardDeadline, isEdit);
    const pushAlertTime = f.alertSameAsEvent && f.hasTime ? f.startTime : f.pushAlertTime;
    this.setOptionalField(result, 'pushAlertTime', pushAlertTime as string, !!pushAlertTime, isEdit);
    this.setOptionalField(
      result, 'repeat', this.buildRepeatRule(), f.repeats, isEdit
    );

    return result;
  }

  private setOptionalField<K extends keyof AppCalendarEventFormResult>(
    result: AppCalendarEventFormResult,
    key: K,
    value: AppCalendarEventFormResult[K],
    condition: boolean,
    isEdit: boolean
  ): void {
    if (condition) {
      result[key] = value;
    } else if (isEdit) {
      result[key] = undefined as AppCalendarEventFormResult[K];
    }
  }
}
